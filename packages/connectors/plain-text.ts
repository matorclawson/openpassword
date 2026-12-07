// Text an owner approves must be the text that is sent: no format, surrogate or private-use characters (which
// include bidirectional overrides and zero-width marks), and no control characters but line breaks and tabs.
export function hiddenCharacters(text: string) {
  return /[\p{Cf}\p{Cs}\p{Co}]/u.test(text) || /\p{Cc}/u.test(text.replace(/[\r\n\t]/g, ''))
}
