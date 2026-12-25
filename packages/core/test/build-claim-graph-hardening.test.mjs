import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { buildClaimGraph, buildPack, mountPack, query } from '../dist/index.js';

function makeArgumentsObject() {
  return (function () {
    return arguments;
  })();
}

function stripProto(value) {
  Object.setPrototypeOf(value, Object.prototype);
  return value;
}

test('buildClaimGraph snapshots doc fields once to prevent multi-read getter TOCTOU', () => {
  let textReads = 0;
  let idReads = 0;
  let headingReads = 0;
  const doc = {
    get id() {
      idReads += 1;
      return idReads === 1 ? 'doc-alpha' : 'mutated-id';
    },
    get heading() {
      headingReads += 1;
      return headingReads === 1 ? 'Alpha' : 999;
    },
    get text() {
      textReads += 1;
      if (textReads === 1) {
        return 'Alpha is deterministic. See [Spec](spec-url) and [[WikiTopic]].\n# Heading\nHeading is defined clearly.';
      }
      throw new Error('doc.text must not be read more than once');
    },
  };

  const graph = buildClaimGraph([doc]);
  assert.equal(textReads, 1);
  assert.equal(idReads, 1);
  assert.equal(headingReads, 1);
  assert.ok(graph.edges.some((edge) => edge.p === 'ref'));
  assert.ok(graph.edges.some((edge) => edge.p === 'mentions'));
  assert.ok(graph.edges.some((edge) => edge.p === 'defined_as'));
  assert.ok(graph.edges.some((edge) => edge.p === 'is'));
});

test('buildClaimGraph reads a definition below a heading and over a wrapped line', () => {
  const claims = (text) => {
    const graph = buildClaimGraph([{ id: 'd1', text }]);
    const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
    return graph.edges
      .filter((edge) => edge.p === 'is')
      .map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}`)
      .sort();
  };
  const refund = 'a refund -> a payment back to the customer';
  for (const eol of ['\n', '\r\n']) {
    for (const lines of [
      ['A refund is a payment back to the customer.'],
      ['# Refunds', '', 'A refund is a payment back to the customer.'],
      ['# Refunds', 'A refund is a payment back to the customer.'],
      ['Refunds', '=======', 'A refund is a payment back to the customer.'],
      ['Read this first:', '', 'A refund is a payment back to the customer.'],
      [
        '| Term |',
        '| --- |',
        '',
        'A refund is a payment back to the customer.',
      ],
      [
        '```sh',
        'npm ci',
        '```',
        '',
        'A refund is a payment back to the customer.',
      ],
      ['A refund is a payment back', 'to the customer.'],
      ['# Refunds', '', 'A refund is a payment', '  back to the', 'customer.'],
    ]) {
      assert.deepEqual(
        claims(lines.join(eol)),
        [refund],
        JSON.stringify(lines)
      );
    }
    // A claim does not go on in another block, and lines of code are not joined.
    for (const lines of [
      ['A refund is a payment', '', 'back to the customer.'],
      ['A refund is a payment', '- back to the customer.'],
      ['A refund is a payment', '# Back to the customer.'],
      ['```', 'A refund is a payment', 'back to the customer.', '```'],
    ]) {
      assert.deepEqual(claims(lines.join(eol)), [], JSON.stringify(lines));
    }
  }
});

test('buildClaimGraph rejects invalid maxEdgesPerDoc instead of dropping edges on NaN', () => {
  const docs = [
    { id: 'd1', text: 'Alpha is deterministic. See [Link](target).' },
  ];
  for (const badMax of [
    NaN,
    Infinity,
    -Infinity,
    0,
    -0,
    -5,
    1.5,
    '5',
    null,
    true,
  ]) {
    assert.throws(
      () => buildClaimGraph(docs, { maxEdgesPerDoc: badMax }),
      RangeError
    );
  }
  const limited = buildClaimGraph(docs, { maxEdgesPerDoc: 1 });
  assert.equal(limited.edges.length, 1);
  const nullProtoOpts = Object.assign(Object.create(null), {
    maxEdgesPerDoc: 1,
  });
  assert.equal(buildClaimGraph(docs, nullProtoOpts).edges.length, 1);
});

test('buildClaimGraph ends a heading definition at the next heading', () => {
  const definitions = (lines, eol) => {
    const graph = buildClaimGraph([{ id: 'd1', text: lines.join(eol) }]);
    const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
    return graph.edges
      .filter((edge) => edge.p === 'defined_as')
      .map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}`)
      .sort();
  };
  const privacy = ['', '## Privacy', '', 'We store the email address.'];
  for (const eol of ['\n', '\r\n']) {
    assert.deepEqual(
      definitions(
        ['## Refunds', '', '- in 14 days', '- by bank', ...privacy],
        eol
      ),
      [
        'privacy -> we store the email address',
        'refunds -> - in 14 days - by bank',
      ]
    );
    assert.deepEqual(
      definitions(
        ['## Refunds', '', '```sh', 'refund', '# all', '```', ...privacy],
        eol
      ).at(-1),
      'refunds -> sh refund all'
    );
    // A heading directly below still gives its text to the heading above.
    assert.deepEqual(definitions(['# Policies', ...privacy], eol), [
      'policies -> privacy we store the email address',
      'privacy -> we store the email address',
    ]);
  }
});

test('buildClaimGraph rejects non-plain, exotic, sparse, and mutating inputs without instanceof Error', () => {
  const validDoc = { id: 'd1', text: 'Knolo is verifiable.' };

  for (const badDocs of [null, undefined, 'docs', {}, new Uint8Array([1])]) {
    assert.throws(() => buildClaimGraph(badDocs), TypeError);
  }

  const sparse = new Array(2);
  sparse[1] = validDoc;
  assert.throws(() => buildClaimGraph(sparse), /sparse/i);

  const mutatingDocs = [
    {
      id: 'd1',
      get text() {
        mutatingDocs.push({ id: 'd2', text: 'Extra is injected.' });
        return 'Knolo is verifiable.';
      },
    },
  ];
  assert.throws(() => buildClaimGraph(mutatingDocs), /mutated/i);

  const exoticList = [
    null,
    [],
    new Date(),
    new Map(),
    new Set(),
    /abc/,
    new Error('boom'),
    vm.runInNewContext('new Error("cross-realm")'),
    Promise.reject(new Error('ignored')),
    new Uint8Array([1]),
    makeArgumentsObject(),
    stripProto(new Map()),
    stripProto(new Date()),
    stripProto(new Error('stripped')),
    stripProto(vm.runInNewContext('new Error("stripped-cross")')),
    Object.defineProperty(
      { text: 'Knolo is verifiable.' },
      Symbol.toStringTag,
      {
        value: 'Spoofed',
        configurable: true,
      }
    ),
    Object.create({ maxEdgesPerDoc: 1, text: 'inherited' }),
  ];
  // Attach catch handler to rejected promise in test input so Node does not emit unhandledRejection.
  exoticList[8].catch(() => {});

  for (const exotic of exoticList) {
    assert.throws(() => buildClaimGraph([validDoc], exotic), TypeError);
    assert.throws(() => buildClaimGraph([exotic]), TypeError);
  }

  assert.throws(() => buildClaimGraph([{ text: 123 }]), /string text/i);
  assert.throws(() => buildClaimGraph([{ text: 'ok', id: 42 }]), /doc id/i);
  assert.throws(
    () => buildClaimGraph([{ text: 'ok', heading: false }]),
    /doc heading/i
  );
});

test('buildClaimGraph reads a definition in a Markdown list like a paragraph', () => {
  const graphOf = (text) => buildClaimGraph([{ id: 'glossary', text }]);
  const expected = graphOf('Rustup is an installer.\n\nCargo is a build tool.');
  assert.deepEqual(expected.nodes.map((node) => node.label).sort(), [
    'a build tool',
    'an installer',
    'cargo',
    'rustup',
  ]);

  for (const [first, second] of [
    ['-', '-'],
    ['*', '*'],
    ['+', '+'],
    ['1.', '2.'],
    ['1)', '2)'],
  ]) {
    for (const eol of ['\n', '\r\n']) {
      const text = `${first} Rustup is an installer.${eol}${second} Cargo is a build tool.${eol}`;
      assert.deepEqual(graphOf(text), expected, JSON.stringify(text));
    }
  }

  // A pronoun is not a subject, in a list or in a paragraph.
  assert.deepEqual(graphOf('- It is an installer.').edges, []);
  // A hyphen that belongs to the word stays.
  const flag = graphOf('-Xmx is a JVM flag.');
  assert.ok(flag.nodes.some((node) => node.label === '-xmx'));
});

test('buildClaimGraph preserves whole surrogate pairs when truncating heading definition sentences', () => {
  const prefix = 'a'.repeat(198);
  const text = `# Topic\n${prefix}🚀 tail text here.`;
  const graph = buildClaimGraph([{ id: 'd1', text }]);
  const defEdge = graph.edges.find((edge) => edge.p === 'defined_as');
  assert.ok(defEdge);
  const targetNode = graph.nodes.find((node) => node.id === defEdge.to);
  assert.ok(targetNode);
  for (let i = 0; i < targetNode.label.length; i++) {
    const code = targetNode.label.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = targetNode.label.charCodeAt(i + 1);
      assert.ok(
        next >= 0xdc00 && next <= 0xdfff,
        'unpaired high surrogate in node label'
      );
      i += 1;
    } else {
      assert.ok(
        code < 0xdc00 || code > 0xdfff,
        'unpaired low surrogate in node label'
      );
    }
  }
});

test('buildClaimGraph reads an is/are subject in any alphabet', async () => {
  const isEdges = (text) => {
    const graph = buildClaimGraph([{ id: 'd1', text }]);
    const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
    return graph.edges
      .filter((edge) => edge.p === 'is')
      .map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}`);
  };
  for (const [subject, label] of [
    ['Sao Paulo', 'sao paulo'],
    ['São Paulo', 'sao paulo'],
    ['São Paulo'.normalize('NFD'), 'sao paulo'],
    ['The naïve method', 'the naive method'],
    ['Übergrößen', 'ubergroßen'],
    ['Москва', 'москва'],
    ['北京', '北京'],
  ]) {
    assert.deepEqual(isEdges(`${subject} is large. More text.`), [
      `${label} -> large`,
    ]);
  }
  assert.deepEqual(isEdges('São Paulo é grande. Größe: is open.'), []);

  // The new claim widens a query like the same claim in plain letters does.
  const pack = await mountPack({
    src: await buildPack([
      { id: 'city', text: 'São Paulo is the largest city in Brazil.' },
      { id: 'visa', text: 'Brazil issues a visa within ten days.' },
    ]),
  });
  const hits = query(pack, 'são paulo', {
    graph: { expand: true },
    queryExpansion: { enabled: false },
  });
  assert.deepEqual(hits.map((hit) => hit.source).sort(), ['city', 'visa']);
});

test('buildClaimGraph ends an is/are subject at the first verb', () => {
  const graph = buildClaimGraph([
    {
      id: 'd1',
      text: 'Paris is a city that is in France. Kafka is fast and Redis is faster.',
    },
  ]);
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label]));
  const isEdges = graph.edges
    .filter((edge) => edge.p === 'is')
    .map((edge) => `${labels.get(edge.from)} -> ${labels.get(edge.to)}`)
    .sort();
  assert.deepEqual(isEdges, [
    'kafka -> fast and redis is faster',
    'paris -> a city that is in france',
  ]);
});

test('buildClaimGraph reads docs that are class instances or come from another realm', () => {
  class Doc {
    constructor(fields) {
      Object.assign(this, fields);
    }
  }
  class Page extends Doc {}

  const fields = [
    { id: 'd1', heading: 'Valve', text: 'A valve is part of the pump.' },
    { id: 'd2', text: 'See [[Valve]] and [manual](https://example.com).' },
  ];
  const expected = buildClaimGraph(fields);
  assert.ok(expected.edges.length > 0);

  const sources = {
    'class instances': fields.map((doc) => new Doc(doc)),
    'instances of a derived class': fields.map((doc) => new Page(doc)),
    'records of another realm': fields.map((doc) =>
      vm.runInNewContext(`(${JSON.stringify(doc)})`)
    ),
  };
  for (const [name, docs] of Object.entries(sources)) {
    assert.deepEqual(buildClaimGraph(docs), expected, name);
  }

  class Inherited {
    get text() {
      return 'Knolo is verifiable.';
    }
  }
  assert.throws(() => buildClaimGraph([new Inherited()]), /own string text/i);

  const revoked = Proxy.revocable(new Doc(fields[0]), {});
  revoked.revoke();
  // Built-ins stay rejected without a prototype, or behind the one of a class.
  class Tagged {
    get [Symbol.toStringTag]() {
      return 'Object';
    }
  }
  const hidden = [null, Object.prototype, Doc.prototype].flatMap((prototype) =>
    [
      new WeakRef({}),
      new FinalizationRegistry(() => {}),
      new Map(),
      new Date(0),
    ].map((value) => Object.setPrototypeOf(value, prototype))
  );
  hidden.push(Object.setPrototypeOf(new Error('x'), Tagged.prototype));
  for (const doc of [
    revoked.proxy,
    ...hidden.map((value) => Object.assign(value, fields[0])),
  ]) {
    assert.throws(() => buildClaimGraph([doc]), /must be a plain object/i);
  }
});
