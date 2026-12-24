/** Whole phrases, not words: a bare "yes" or "okay" can answer the Agent, so it is not small talk. English, German, Portuguese. */
const PHRASES = [
  'hi', 'hello', 'hey', 'hi there', 'hello there', 'hey there', 'good morning', 'good afternoon', 'good evening', 'good night',
  'thanks', 'thank you', 'thanks a lot', 'thank you very much', 'thank you so much', 'cheers',
  'bye', 'bye bye', 'goodbye', 'good bye', 'see you', 'see you later', 'see you soon', 'talk to you later', 'talk to you soon', 'talk soon',
  'have a good day', 'have a nice day', 'have a good evening', 'have a good night', 'have a good one',
  "that's all", 'that is all', 'that was all', "that's it", 'that is it', 'that was it',
  "yes that's all", 'yes that is all', 'yes that was all', "no that's all", 'no that is all', 'no that was all',
  'hallo', 'moin', 'guten morgen', 'guten tag', 'guten abend', 'gute nacht', 'danke', 'danke schön', 'dankeschön', 'vielen dank',
  'tschüss', 'tschüs', 'ciao', 'bis später', 'bis bald', 'bis dann', 'auf wiederhören', 'auf wiedersehen',
  'das ist alles', 'das war alles', "das war's", 'das wars', 'ja das war alles', "ja das war's", 'nein das war alles', "nein das war's",
  'oi', 'olá', 'bom dia', 'boa tarde', 'boa noite', 'obrigado', 'muito obrigado', 'tchau', 'até logo', 'até mais',
  'é só isso', 'era só isso', 'sim é só isso', 'sim era só isso',
].map((phrase) => phrase.split(' '));

const wordsOf = (text: string) => text.normalize('NFKC').toLowerCase().replaceAll('’', "'").match(/[\p{L}\p{N}]+(?:'\p{L}+)*/gu) ?? [];

/** What is left of a name however speech recognition spells its vowels: Stacy, Stacey and Staci are "stc". */
const consonants = (word: string) => word.normalize('NFD').replaceAll(/[^a-zß]|[aeiouy]/g, '').replaceAll(/(.)\1+/g, '$1');

/** Whether these words are nothing but greetings, thanks and goodbyes, the Agent's name aside. One other word, and it is not.
 * Right after such a phrase the name may be misspelled; anywhere else a word that only resembles it counts as another word. */
export function isSmallTalk(text: string, agentName: string): boolean {
  const names = new Set(wordsOf(agentName));
  const first = wordsOf(agentName)[0] ?? '', sound = consonants(first);
  // With fewer than three consonants too many words sound alike: Tony, ten, tiny
  const isName = (word = '') => sound.length >= 3 && word[0] === first[0] && consonants(word) === sound;
  const words = wordsOf(text).filter((word) => !names.has(word));
  // Every place in the words that phrases can reach from the start
  const reached = new Set([0]);
  for (let at = 0; at < words.length; at++) {
    if (!reached.has(at)) continue;
    for (const phrase of PHRASES) {
      if (!phrase.every((word, i) => words[at + i] === word)) continue;
      const next = at + phrase.length;
      reached.add(next);
      if (isName(words[next])) reached.add(next + 1);
    }
  }
  return reached.has(words.length);
}
