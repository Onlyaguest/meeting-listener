import zh from './locales/zh.mjs';
import en from './locales/en.mjs';
import ja from './locales/ja.mjs';
import ko from './locales/ko.mjs';
import { languages, supported, languageCode } from './locales/languages.mjs';

const messages = { zh, en, ja, ko };
const picker = document.getElementById('uiLanguage');
const key = 'zaowushi.language';
const query = new URLSearchParams(location.search);
const explicit = languageCode(query.get('lang'), '');
let saved;
try { saved = languageCode(localStorage.getItem(key), ''); } catch {}
const preferred = (navigator.languages || [navigator.language]).map(l => languageCode(l, '')).find(Boolean);
export let locale = explicit || saved || preferred || 'zh';

export function t(id, args = {}) {
  const template = messages[locale]?.[id] ?? zh[id] ?? id;
  return template.replace(/\{(\w+)\}/g, (_, k) => String(args[k] ?? ''));
}
export function localizedURL(link, language = locale) {
  const url = new URL(link, location.href);
  url.searchParams.set('lang', language);
  return url.href;
}
export function voiceName(id, fallback) {
  return Object.hasOwn(zh, id) ? t(id) : fallback || id;
}
export function requestError(status, message) {
  const id = Object.keys(zh).find(k => k.startsWith('e.') && zh[k] === message);
  const display = id ? t(id) : locale === 'zh' && message ? message :
    status >= 500 ? t('e.agora') : t('requestFailed', { status });
  return Object.assign(new Error(display), { status });
}
export function errorText(err) {
  if (err.name === 'NotAllowedError' || err.name === 'NotFoundError') return t('e.mic');
  if (err.name === 'TypeError' && /fetch|network/i.test(err.message)) return t('e.network');
  return err.message;
}
export function onLocaleChange(fn) {
  picker.addEventListener('change', fn);
}
function translate() {
  document.documentElement.lang = languages[locale].tag;
  picker.value = locale;
  picker.setAttribute('aria-label', t('uiLanguage'));
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  // Only static, trusted copy such as the headline contains inline markup.
  for (const el of document.querySelectorAll('[data-rich]')) el.innerHTML = t(el.dataset.rich);
  for (const attr of ['alt','aria-label','placeholder','data-sample']) {
    const key = 'data-i18n-' + attr;
    for (const el of document.querySelectorAll('[' + key + ']')) el.setAttribute(attr, t(el.getAttribute(key)));
  }
  for (const link of document.querySelectorAll('a[href]')) {
    if (link.origin === location.origin && ['/', '/meeting.html'].includes(link.pathname)) link.href = localizedURL(link.href);
  }
  const form = document.getElementById('gate');
  if (form) {
    const action = new URL('/__gate', location.origin);
    for (const k of ['try', 'demoLang']) if (query.has(k)) action.searchParams.set(k, query.get(k));
    if (query.get('new') === '1') {
      action.searchParams.set('new', '1');
      for (const k of ['mode', 'translate', 'backup']) if (query.has(k)) action.searchParams.set(k, query.get(k));
    }
    form.action = localizedURL(action);
  }
}
for (const lang of supported) picker.add(new Option(languages[lang].name,lang));
function remember() {
  try { localStorage.setItem(key,locale); } catch {}
}
picker.addEventListener('change', () => {
  locale = languageCode(picker.value);
  remember();
  history.replaceState(history.state,'',localizedURL(location.href));
  translate();
});
if (explicit) remember();
translate();
