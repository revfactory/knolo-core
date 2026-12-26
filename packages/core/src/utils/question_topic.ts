/** Punctuation written around a word in a question, not marks inside it such as `node.js`. */
const PUNCTUATION_BEFORE = '([{"\'\u2018\u201c\u00bf\u00a1';
const PUNCTUATION_AFTER =
  ')]}"\'\u2019\u201d?!.,;:\u2026\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f';

/** Words that phrase a question. They say nothing about its topic. */
const QUESTION_WORDS = new Set(
  (
    "a about an and any are as at be been by can could did do does for from had has have how how's i i'm i've if in " +
    "into is it it's its may me might my of on or our please shall should so tell than that that's the their them " +
    "then there there's these they this those to was we were what what's when when's where where's which who who's " +
    'whom whose why will with would you your'
  ).split(' ')
);

/**
 * The part of a question that a search looks for: "How do refunds work?" gives
 * "refunds work?". With the other words a V4 pack ranks pages by `how` and `do`,
 * and a V5 image finds nothing, because a chunk must have every word.
 *
 * Quoted parts stay, and so do the last word ("a will") and words with a capital
 * letter inside a sentence ("IT", "May").
 */
export function topicOfQuestion(question: string): string {
  const parts = question.match(/"[^"]*"|[^\s"]+/gu) ?? [];
  const last = parts.map((part) => bareWord(part) !== '').lastIndexOf(true);
  const topic = parts.filter(
    (part, index) =>
      index === last ||
      !isQuestionWord(part, index === 0 || /[.?!]$/u.test(parts[index - 1]))
  );
  return topic.length < parts.length && last >= 0 ? topic.join(' ') : question;
}

function isQuestionWord(part: string, first: boolean): boolean {
  if (part.startsWith('"')) return false;
  let word = bareWord(part).replace('\u2019', "'");
  if (first || /^I(?!\p{L})/u.test(word)) {
    word = word.charAt(0).toLowerCase() + word.slice(1);
  }
  return QUESTION_WORDS.has(word);
}

/** The word without the punctuation around it. */
export function bareWord(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && PUNCTUATION_BEFORE.includes(word[start])) start += 1;
  while (end > start && PUNCTUATION_AFTER.includes(word[end - 1])) end -= 1;
  return word.slice(start, end);
}
