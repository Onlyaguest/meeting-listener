import { t, locale } from './i18n.mjs';

const groups = [
  ['evidence', ['outcome', 'baseline', 'stack', 'constraints', 'misunderstandings', 'alignment_question', 'unresolved', 'agreed']],
  ['suggestion', ['direction', 'pilot', 'ask', 'demoIdea']],
];

// SA-only view used both in the live room and for pasted notes.
export function showSolution(box, solution) {
  const version = JSON.stringify([locale, solution]);
  if (box.version === version) return;
  box.version = version;
  const parts = [];
  const copy = [];
  for (const [title, keys] of groups) {
    const present = keys.filter(key => solution[key]);
    if (!present.length) continue;
    const block = document.createElement('section');
    block.className = 'solution-group ' + title;
    const heading = document.createElement('h3');
    heading.textContent = t('solution.' + title);
    block.append(heading);
    copy.push(heading.textContent);
    const fields = document.createElement('dl');
    for (const key of present) {
      const label = document.createElement('dt');
      const content = document.createElement('dd');
      label.textContent = t('solution.' + key);
      content.textContent = solution[key];
      fields.append(label,content);
      copy.push(label.textContent + ' · ' + content.textContent);
    }
    block.append(fields);
    parts.push(block);
    copy.push('');
  }
  if (!parts.length) {
    const empty = document.createElement('p');
    empty.className = 'solution-placeholder';
    empty.textContent = t('solution.wait');
    box.replaceChildren(empty);
    return;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn pill copy-brief';
  button.textContent = t('solution.copy');
  button.onclick = async () => {
    const draft = copy.join('\n');
    try {
      await navigator.clipboard.writeText(draft);
      button.textContent = t('solution.copied');
      setTimeout(() => { button.textContent = t('solution.copy'); },1800);
    } catch {
      const field = document.createElement('textarea');
      field.value = draft;
      field.className = 'field';
      field.rows = 6;
      field.setAttribute('aria-label', t('solution.copy'));
      button.replaceWith(field);
      field.select();
    }
  };
  box.replaceChildren(...parts,button);
}
