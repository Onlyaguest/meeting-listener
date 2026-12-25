// Only ship a language after its messages, prompts and speech profile are ready.
export const languages = {
  zh: { name: '中文', tag: 'zh-CN', active: true, builder: 'pro_male', female: 'warm_female', male: 'pro_male' },
  en: { name: 'English', tag: 'en-US', active: true, builder: 'en_male', female: 'en_female', male: 'en_male' },
  ja: { name: '日本語', tag: 'ja-JP', active: true, builder: 'ja_male', female: 'ja_female', male: 'ja_male' },
  ko: { name: '한국어', tag: 'ko-KR', active: true, builder: 'ko_male', female: 'ko_female', male: 'ko_male' },
};
export const supported = Object.keys(languages).filter(code => languages[code].active);

export function languageCode(input, fallback = 'zh') {
  const base = String(input || '').trim().toLowerCase().split(/[-_]/)[0];
  return supported.includes(base) ? base : fallback;
}
