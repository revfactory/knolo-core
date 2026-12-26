import assert from 'node:assert/strict';
import test from 'node:test';
import {
  askCortex,
  createCortexSession,
  runCortexRetrievalRound,
  verifyCortexAnswer,
} from '../dist/cortex/index.js';
import { buildPack, createKnowledgeImageV5 } from '../dist/index.js';
import { topicOfQuestion } from '../dist/utils/question_topic.js';

const pages = {
  gift: 'Gift cards are valid for two years.',
  refund: 'Refunds of gift cards take 14 days.',
  chat: 'Can you tell us about a problem? Tell me in the chat how you use the app.',
};
const v5 = (texts) =>
  createKnowledgeImageV5({
    objects: Object.entries(texts).map(([source, text]) => ({
      kind: 'chunk',
      bytes: new TextEncoder().encode(text),
      meta: { source },
    })),
  }).bytes;
const v4 = (texts) =>
  buildPack(Object.entries(texts).map(([id, text]) => ({ id, text })));

async function find(image, question, session = {}) {
  const trace = await askCortex(
    await createCortexSession({ image, ...session }),
    { question, mode: 'find_relevant' }
  );
  assert.equal(trace.question, question);
  if (!session.retriever) {
    const verified = await verifyCortexAnswer({
      image,
      question,
      result: trace,
    });
    assert.equal(verified.ok, true, verified.message);
  }
  return {
    query: trace.rounds[0].query,
    sources: trace.selectedEvidence.map((item) => item.source),
  };
}

test('a V5 image answers a question by its topic', async () => {
  const image = v5(pages);
  for (const [question, sources] of [
    ['gift cards', ['gift', 'refund']],
    ['What is a gift card?', ['gift', 'refund']],
    ['Can you tell me about gift cards?', ['gift', 'refund']],
    ['Are gift cards valid?', ['gift']],
  ]) {
    const found = await find(image, question);
    assert.deepEqual(found.sources.sort(), sources, question);
  }
  const { query } = await find(image, 'What is a gift card?');
  assert.equal(query, 'gift card');
});

test('a V4 pack ranks by the topic of a question', async () => {
  const image = await v4(pages);
  const { query, sources } = await find(
    image,
    'Can you tell me about gift cards?'
  );
  assert.deepEqual(sources, ['gift', 'refund']);
  assert.equal(query, 'gift cards?');
});

test('only words that phrase the question are left out', () => {
  for (const [question, topic] of [
    ['What\u2019s the refund window?', 'refund window?'],
    ['Do I have to pay? If so, when is it due?', 'pay? due?'],
    ['Why is it not refunded?', 'not refunded?'],
    // Quoted words, the last word, and words with a capital letter stay.
    ['Where is "how to pay" explained?', '"how to pay" explained?'],
    ['What is a will?', 'will?'],
    ['Who is in IT?', 'IT?'],
    ['IT support hours', 'IT support hours'],
    ['Is the office open in May or June?', 'office open May June?'],
  ]) {
    assert.equal(topicOfQuestion(question), topic);
  }
  for (const question of [
    'refund   policy',
    'What',
    'the',
    '???',
    '\ud658\ubd88\uc740 \uc5b8\uc81c \ub418\ub098\uc694?',
  ]) {
    assert.equal(topicOfQuestion(question), question);
  }
});

test('V5 rounds do not search for the punctuation of a question', async () => {
  const image = v5({
    may: 'A customer may cancel within 30 days.',
    yes: 'Can a customer cancel? Yes.',
    install: 'Install node.js first.',
    node: 'A node runs js.',
  });
  for (const question of [
    'customer cancel',
    'customer cancel?',
    'customer, cancel.',
    '\u201ccustomer\u201d (cancel)',
    'customer cancel\uff1f',
  ]) {
    const { sources } = await find(image, question);
    assert.deepEqual(sources.sort(), ['may', 'yes'], question);
  }
  // Marks inside a word still count.
  assert.deepEqual((await find(image, 'node.js?')).sources, ['install']);

  const session = await createCortexSession({ image });
  const round = await runCortexRetrievalRound(session, {
    query: 'can a customer cancel?',
  });
  assert.equal(round.query, 'can a customer cancel');
  assert.equal(round.lexicalHitIds.length, 2);
});

test('a host retriever and a model get the whole question', async () => {
  const question = 'Can you tell me about gift cards?';
  const queries = [];
  const retriever = ({ query }) => {
    queries.push(query);
    return { hits: [] };
  };
  await find(v5(pages), question, { retriever });
  assert.deepEqual(queries, [question]);

  // A planned subquestion runs as the model wrote it.
  const asked = [];
  const model = {
    planQuestion: (input) => {
      asked.push(input.question);
      return { subquestions: ['how gift cards', 'gift card'] };
    },
  };
  const session = await createCortexSession({ image: v5(pages), model });
  const trace = await askCortex(session, { question });
  assert.deepEqual(asked, [question]);
  assert.deepEqual(
    trace.rounds.map((round) => round.query),
    ['how gift cards', 'gift card']
  );
});
