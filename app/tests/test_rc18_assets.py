"""Versioned offline assets, transport headers and persistent UI preferences."""
import hashlib
import re
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import urljoin, urlsplit

from helpers import Instance, STRONG, make_user
from test_database import backends
from test_rc10 import instance


class Rc18Assets(unittest.TestCase):
    def setUp(self):
        self.inst = Instance().start()
        self.addCleanup(self.inst.cleanup)
        self.inst.setup()
        self.client = self.inst.admin()

    def asset_graph(self):
        pending = ["/"]
        seen = set()
        references = {}
        while pending:
            path = pending.pop()
            if path in seen:
                continue
            seen.add(path)
            response = self.client.get(path)
            self.assertEqual(response.status, 200, path)
            urls = re.findall(r"""["']((?:/static/|\.\.?/)[^"'?\s<>]+\.(?:js|css|svg)(?:\?[^"'\s<>]*)?|/favicon\.svg(?:\?[^"'\s<>]*)?)["']""",
                              response.text)
            for url in urls:
                resolved = urljoin(path, url)
                self.assertIn("?v=", resolved, (path, resolved))
                references[urlsplit(resolved).path] = resolved
                pending.append(resolved)
            if path == "/":
                self.assertEqual(response.headers["cache-control"], "no-cache")
            else:
                self.assertEqual(response.headers["cache-control"], "public, max-age=31536000, immutable")
                conditional = self.client.get(path, headers={"If-None-Match": response.headers["etag"]})
                self.assertEqual(conditional.status, 304)
                self.assertEqual(conditional.body, b"")
        self.assertIn("/static/js/dom.js", references)
        self.assertIn("/static/img/logo.svg", references)
        self.assertIn("/favicon.svg", references)
        self.assertGreater(len(references), 15)
        return references

    def test_every_transitive_asset_changes_url_on_upgrade_even_when_version_is_hidden(self):
        self.assertEqual(self.client.patch("/api/admin/settings", {"show_version_on_login": False}).status, 200)
        for release in ("1.0.1-rc.17", "1.0.1-rc.18"):
            with patch("twincheck.web.app.VERSION", release):
                graph = self.asset_graph()
                self.assertNotIn(release, self.inst.client().get("/").text)
                if release.endswith("17"):
                    previous = graph
                else:
                    self.assertEqual(previous.keys(), graph.keys())
                    self.assertTrue(all(previous[key] != graph[key] for key in graph))
        for path in ("/static/js/dom.js", "/static/css/app.css", "/static/img/logo.svg",
                     "/static/js/dom.js?v=old-release"):
            self.assertEqual(self.client.get(path).headers["cache-control"], "no-cache", path)

    def test_coop_requires_https_or_the_direct_trusted_proxy(self):
        from twincheck.web.security import secure_transport
        from twincheck.config import parse_networks
        from twincheck.web.framework import Request

        trusted = parse_networks("10.2.3.4/32")
        for scheme, peer, forwarded, expected in (
            ("https", "192.0.2.1", "", True),
            ("http", "192.0.2.1", "https", False),
            ("http", "10.2.3.4", "https", True),
            ("http", "10.2.3.4", "http", False),
            ("http", "10.2.3.4", "https, http", False),
        ):
            request = Request({"scheme": scheme, "type": "http", "method": "GET", "path": "/",
                               "client": (peer, 1), "headers": [(b"x-forwarded-proto", forwarded.encode())]})
            self.assertEqual(secure_transport(request, trusted), expected)
        self.assertNotIn("cross-origin-opener-policy", self.client.get("/").headers)
        trusted_inst = Instance(env={"TRUSTED_PROXIES": "127.0.0.1/32"}).start()
        self.addCleanup(trusted_inst.cleanup)
        response = trusted_inst.client().get("/", headers={"X-Forwarded-Proto": "https"})
        self.assertEqual(response.headers["cross-origin-opener-policy"], "same-origin")


class Rc18Preferences(unittest.TestCase):
    def test_login_explicit_theme_wins_and_plain_login_preserves_account_preference(self):
        inst = Instance().start()
        self.addCleanup(inst.cleanup)
        inst.setup()
        client = inst.client()
        for theme in ("light", "dark"):
            response = client.post("/api/login", {"username": "admin", "password": STRONG, "theme": theme})
            self.assertEqual(response.status, 200, response.text)
            client.csrf = response.json()["csrf"]
            self.assertEqual(response.json()["user"]["theme"], theme)
            self.assertEqual(client.get("/api/bootstrap").json()["user"]["theme"], theme)
            self.assertEqual(client.post("/api/logout").status, 200)
            self.assertIn(f'data-theme="{theme}"', client.get("/").text)
        response = client.post("/api/login", {"username": "admin", "password": STRONG, "theme": "invalid"})
        self.assertEqual(response.status, 400)
        self.assertEqual(client.login("admin", STRONG).json()["user"]["theme"], "dark")

    def test_preferences_are_validated_isolated_and_survive_restart_on_both_engines(self):
        with tempfile.TemporaryDirectory() as tmp:
            for params in backends(tmp):
                with self.subTest(backend=params["type"]), instance(params) as inst:
                    admin = inst.admin()
                    _, other = make_user(admin, "preferences-user", [])
                    choices = {"scope": "all", "rows:metadata": "100",
                               "filters:metadata": {"status": "decided", "search": "example"},
                               "hint:analysis": True}
                    for key, value in choices.items():
                        response = admin.post("/api/me/preferences", {"key": key, "value": value})
                        self.assertEqual(response.status, 200, response.text)
                    self.assertEqual(admin.get("/api/me/preferences").json()["preferences"], choices)
                    self.assertEqual(other.get("/api/me/preferences").json()["preferences"], {})
                    for key, value in (("scope", "all"), ("rows:metadata", "0"),
                                       ("password", "should-not-be-stored"), ("hint:analysis", "yes"),
                                       ("filters:metadata", {"search": ["unsupported"]})):
                        self.assertEqual(other.post("/api/me/preferences", {"key": key, "value": value}).status, 400)
                    inst.stop()
                    inst.start()
                    admin = inst.admin()
                    self.assertEqual(admin.get("/api/bootstrap").json()["user"]["preferences"], choices)
