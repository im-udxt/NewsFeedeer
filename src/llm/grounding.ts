const COMMON_WORDS = new Set([
  'The', 'This', 'That', 'These', 'Those', 'It', 'They', 'There', 'Here', 'What', 'When', 'Where',
  'Which', 'While', 'With', 'Without', 'And', 'But', 'For', 'From', 'Into', 'Over', 'After',
  'Before', 'Under', 'Between', 'During', 'Its', 'His', 'Her', 'Their', 'Our', 'Your', 'You',
  'We', 'He', 'She', 'A', 'An', 'In', 'On', 'At', 'By', 'To', 'Of', 'Is', 'Are', 'Was', 'Were',
  'Be', 'Been', 'Has', 'Have', 'Had', 'Will', 'Would', 'Can', 'Could', 'May', 'Might', 'Now',
  'New', 'Not', 'No', 'Yes', 'One', 'Two', 'Three', 'Also', 'Because', 'So', 'If', 'Then',
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December',
]);

const STRUCTURAL_NUMBERS = new Set(['0', '1', '2', '100']);

export interface GroundingReport {
  score: number;
  checked: number;
  unsupported: string[];
}

function normaliseForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‐-―]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/,(?=\d{3}\b)/g, '')
    .replace(/\s+/g, ' ');
}

function numericTokens(text: string): string[] {
  const matches = text.match(/\d[\d,]*\.?\d*/g) ?? [];
  return matches
    .map((token) => token.replace(/,(?=\d{3}\b)/g, '').replace(/[.,]+$/, ''))
    .filter((token) => token.length > 0 && !STRUCTURAL_NUMBERS.has(token));
}

function properNouns(text: string): string[] {
  const candidates = text.match(/\b[A-Z][A-Za-z0-9.+-]{2,}\b/g) ?? [];
  const acronyms = text.match(/\b[A-Z]{2,6}\b/g) ?? [];
  const merged = [...candidates, ...acronyms]
    .map((token) => token.replace(/[.]+$/, ''))
    .filter((token) => token.length >= 3 && !COMMON_WORDS.has(token));
  return [...new Set(merged)];
}

function quotedSpans(text: string): string[] {
  const matches = text.match(/"([^"]{12,160})"/g) ?? [];
  return matches.map((span) => span.slice(1, -1));
}

function numberAppears(token: string, haystack: string): boolean {
  if (haystack.includes(token)) return true;
  const asNumber = Number(token);
  if (!Number.isFinite(asNumber)) return false;
  if (Number.isInteger(asNumber) && haystack.includes(asNumber.toLocaleString('en-US'))) return true;
  if (token.includes('.')) {
    const trimmed = token.replace(/\.0+$/, '');
    if (trimmed !== token && haystack.includes(trimmed)) return true;
  }
  return false;
}

export function checkGrounding(summary: string, sourceText: string, extraContext = ''): GroundingReport {
  const haystack = normaliseForMatch(`${sourceText}\n${extraContext}`);
  const unsupported: string[] = [];
  let checked = 0;

  for (const token of numericTokens(summary)) {
    checked += 1;
    if (!numberAppears(token, haystack)) unsupported.push(`number:${token}`);
  }

  for (const noun of properNouns(summary)) {
    checked += 1;
    if (!haystack.includes(normaliseForMatch(noun))) unsupported.push(`entity:${noun}`);
  }

  for (const quote of quotedSpans(summary)) {
    checked += 1;
    if (!haystack.includes(normaliseForMatch(quote))) unsupported.push(`quote:${quote.slice(0, 40)}`);
  }

  if (checked === 0) return { score: 1, checked: 0, unsupported: [] };

  const score = (checked - unsupported.length) / checked;
  return { score: Number(score.toFixed(3)), checked, unsupported };
}
