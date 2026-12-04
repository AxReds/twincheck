import { h, mount, field, toast, fieldError, clearFieldError, validateFields, actionAvailability } from '../dom.js';
import { t } from '../i18n.js';
import { post } from '../api.js';
import { langSelect } from '../components.js';
import { themeToggle, loginThemePreference } from '../theme.js';

export function renderLogin(root, state, reboot) {
  const render = () => {
    const user = h('input', { type: 'text', autocomplete: 'username', required: true });
    const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
    let submitting = false;
    const form = h('form', { class: 'form', novalidate: true, onsubmit: async (e) => {
      e.preventDefault();
      if (submitting || !validateFields(user, pass)) return;
      submitting = true;
      const submit = form.querySelector('[type="submit"]');
      actionAvailability(submit, false, t('validation.pending'));
      try {
        const theme = loginThemePreference();
        await post('/api/login', { username: user.value, password: pass.value, ...(theme ? { theme } : {}) }, { allow401: true });
        clearFieldError(pass);
        location.hash = '#/home';
        await reboot();
      } catch (err) {
        if (['invalid_credentials', 'bad_credentials'].includes(err.code)) fieldError(pass, t('error.bad_credentials'), { clear: true, focus: true });
        else toast(err.code === 'too_many_attempts' ? t('error.too_many_attempts', { seconds: err.params.retry_after }) : err.message, 'error');
      } finally {
        submitting = false;
        if (submit.isConnected) actionAvailability(submit, true, '');
      }
    } },
    field('login.username', user), field('login.password', pass),
    h('div', { class: 'actions' }, h('button', { type: 'submit', class: 'btn primary' }, t('login.submit'))));
    mount(root, h('div', { class: 'auth-page' }, h('div', { class: 'auth-card' },
      h('div', { class: 'auth-head' }, h('img', { src: '/static/img/logo.svg', alt: '', class: 'logo' }),
        h('div', { class: 'login-brand' }, h('h1', {}, t('app.name')), h('p', { class: 'hint login-tagline' }, t('login.tagline'))),
        themeToggle(), langSelect(state.locales, () => render())),
      h('h2', { class: 'login-title' }, t('login.title')), form,
      h('p', { class: 'hint login-http-note' }, t('login.plain_http_notice')),
      state.boot?.login_version ? h('footer', { class: 'login-version hint' }, t('app.name'), ' ', state.boot.login_version) : null)));
    user.focus();
  };
  render();
}
