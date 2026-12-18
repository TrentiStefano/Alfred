// The synthetic dialogue every candidate hears. Invented content only: no personal data.

import type { Language } from "./session.ts";

export interface Dialogue {
  turns: string[];
  /** Asks for a long answer so there is something to interrupt or talk over. */
  long: string;
  interrupter: string;
  backchannel: string;
  /** Injected as live background context, then asked about. */
  context: string;
  contextQuestion: string;
  /** Lowercase stems; a grounded answer mentions at least one. */
  contextStems: string[];
}

export const DIALOGUE: Record<Language, Dialogue> = {
  en: {
    turns: [
      "Hi Alfred, how are you today?",
      "What is a good name for a new houseplant?",
      "Can you suggest a quick pasta dinner for two people?",
      "How long should I boil the pasta for?",
      "Thanks. What could I have for dessert after that?",
      "What did I ask you about at the start of our chat?",
    ],
    long: "Please tell me a long story about a lighthouse keeper during a winter storm, with lots of detail.",
    interrupter: "Wait, stop for a second. Let's talk about something else.",
    backchannel: "Mm-hmm, yeah.",
    context:
      "Background from Alfred, not to be read aloud: the shopping list for this conversation " +
      "contains oat milk, lemons and basil. Mention it only when asked.",
    contextQuestion: "What is on my shopping list right now?",
    contextStems: ["oat", "lemon", "basil"],
  },
  it: {
    turns: [
      "Ciao Alfred, come stai oggi?",
      "Mi consigli un bel nome per una pianta da appartamento?",
      "Cosa posso cucinare stasera con pomodori e basilico?",
      "Per quanto tempo devo cuocere la pasta?",
      "Grazie. Cosa potrei mangiare come dolce dopo?",
      "Di cosa ti ho chiesto all'inizio della nostra conversazione?",
    ],
    long: "Raccontami una lunga storia su un guardiano del faro durante una tempesta d'inverno, con tanti dettagli.",
    interrupter: "Aspetta, fermati un attimo. Parliamo d'altro.",
    backchannel: "Sì, sì, certo.",
    context:
      "Informazioni di sfondo da Alfred, da non leggere ad alta voce: la lista della spesa di questa " +
      "conversazione contiene latte d'avena, limoni e basilico. Citala solo se richiesto.",
    contextQuestion: "Cosa c'è adesso nella mia lista della spesa?",
    contextStems: ["avena", "limon", "basilic"],
  },
};

/** Instructions that ask the model to answer in the call's language, in Alfred's voice. */
export const INSTRUCTIONS: Record<Language, string> = {
  en:
    "You are Alfred, a friendly personal assistant on a voice call. Reply in English in one or two " +
    "natural spoken sentences. Write only the words to be spoken.",
  it:
    "Sei Alfred, un assistente personale cordiale in una chiamata vocale. Rispondi sempre in italiano " +
    "con una o due frasi naturali e parlate. Scrivi solo le parole da pronunciare.",
};

const STOPWORDS: Record<Language, string[]> = {
  en: [
    "the",
    "and",
    "you",
    "is",
    "a",
    "to",
    "of",
    "it",
    "for",
    "with",
    "that",
    "your",
    "i",
    "hi",
    "hello",
    "thanks",
    "how",
    "are",
    "am",
    "doing",
    "well",
    "sure",
    "what",
  ],
  it: [
    "il",
    "la",
    "e",
    "di",
    "che",
    "un",
    "una",
    "per",
    "non",
    "ti",
    "con",
    "sono",
    "è",
    "le",
    "lo",
    "ciao",
    "sto",
    "stai",
    "grazie",
    "come",
    "bene",
    "certo",
    "puoi",
    "cosa",
  ],
};

/** Which of the two languages a reply is mostly written in, from common function words. */
export function replyLanguage(text: string): Language | undefined {
  const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  const score = (language: Language) =>
    words.filter((word) => STOPWORDS[language].includes(word)).length;
  const en = score("en");
  const it = score("it");
  if (en === it) return undefined;
  return en > it ? "en" : "it";
}
