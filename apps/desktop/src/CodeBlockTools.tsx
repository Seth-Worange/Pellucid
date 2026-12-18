import { useMemo } from 'react';
import { Braces } from 'lucide-react';
import { CustomSelect, type SelectOption } from '../../../shared/CustomSelect.tsx';
import { CopyTextButton } from './CopyLinkButton.tsx';
import { codeLanguages, languageChoice } from './code-style.ts';
import { L, type Locale } from './i18n.ts';

type Props = {
  code: string; tag: string; language?: string; locale: Locale;
  onLanguage: (value: string) => void;
  onSelect?: () => void; disabled?: boolean;
};

export function CodeBlockTools({code, tag, language, locale, onLanguage, onSelect, disabled}: Props) {
  const choice = languageChoice(tag);
  const auto = L(locale, '自动识别', 'Auto-detect');
  const plain = L(locale, '纯文本', 'Plain text');
  const label = choice === 'text' ? plain : language || auto;
  const select = L(locale, '选中代码块', 'Select code block');
  const options = useMemo(() => {
    const list: SelectOption[] = [
      {value:'', label:auto, triggerLabel:label},
      {value:'text', label:plain},
      ...codeLanguages,
    ];
    if (choice && !list.some(o => o.value === choice)) list.splice(2, 0, {value:choice, label});
    return list;
  }, [choice, label, auto, plain]);
  return <span className="code-tools">
    {onSelect && !disabled && <button type="button" className="live-code-handle" title={select} aria-label={select}
      onClick={onSelect}><Braces size={14}/></button>}
    <CustomSelect value={choice} options={options} onChange={onLanguage}
      ariaLabel={L(locale, '代码语言', 'Code language') + ' · ' + label} disabled={disabled}
      size="sm" variant="ghost" typeAhead className="code-language"/>
    <span className="code-print-label">{label}</span>
    <CopyTextButton text={code} label={L(locale,'复制代码','Copy code')} locale={locale} className="code-copy-btn" iconOnly/>
  </span>;
}
