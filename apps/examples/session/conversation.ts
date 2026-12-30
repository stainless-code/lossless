/**
 * The session that the site shows. It is made up: somebody moves the checkout of a tea
 * shop to another payment service. The agent, Lossless and the numbers are real, and
 * `model.ts` answers with the lines that stand here.
 */
export interface Read {
  path: string;
  /** What a summary says about this part of the session. */
  note: string;
}

export interface Turn {
  user: string;
  /** What a summary says when it has the sentence above and no file. */
  gist: string;
  /** What the model reads before it answers, one file for each request. */
  reads: readonly Read[];
  answer: string;
}

export const turns: readonly Turn[] = [
  {
    user: "Move the checkout to the new payment service.",
    gist: "Goal: the new payment service.",
    reads: [
      {
        path: "src/checkout/pay.ts",
        note: "An order is paid in one call, in src/checkout/pay.ts.",
      },
      {
        path: "src/payments/client.ts",
        note: "The new payment service needs two calls: reserve, then take.",
      },
    ],
    answer: "Done. It reserves the money first, then takes it.",
  },
  {
    user: "Staging runs on port 48213, the old shop still has 5432.",
    gist: "The tests go to staging.",
    reads: [
      {
        path: "src/db/pool.ts",
        note: "The tests use the staging database, through src/db/pool.ts.",
      },
      {
        path: "src/db/health.ts",
        note: "src/db/health.ts checks the connection before each test.",
      },
    ],
    // The port is in no file, only in what was said.
    answer: "The tests run against staging now.",
  },
  {
    user: "Never refund an order twice. Ask support first.",
    gist: "A rule for refunds.",
    reads: [
      {
        path: "src/refunds/refund.ts",
        note: "Refunds are made in src/refunds/refund.ts.",
      },
      {
        path: "src/refunds/rules.ts",
        note: "Decision: no order is refunded twice. Support is asked first.",
      },
    ],
    answer: "A second refund stops and opens a ticket.",
  },
  {
    user: "The checkout test fails: 1998 instead of 1999.",
    gist: "A test is off by one.",
    reads: [
      {
        path: "tests/checkout.test.ts",
        note: "The checkout test was wrong by one cent.",
      },
      {
        path: "src/money/round.ts",
        note: "Fixed: src/money/round.ts cut off half a cent.",
      },
    ],
    answer: "Half a cent was cut off. It rounds now.",
  },
  {
    user: "The service can send the same event twice.",
    gist: "An event can come twice.",
    reads: [
      {
        path: "src/events/receive.ts",
        note: "Events of the payment service arrive in src/events/receive.ts.",
      },
      {
        path: "src/events/store.ts",
        note: "Each event is stored with its id. A second one is ignored.",
      },
    ],
    answer: "Its id is stored. The second one is ignored.",
  },
  {
    user: "Show the reserved money in the admin list.",
    gist: "A column for the admin list.",
    reads: [
      {
        path: "src/admin/orders.ts",
        note: "The admin list is built in src/admin/orders.ts.",
      },
      {
        path: "src/admin/columns.ts",
        note: "The admin list has a column for reserved money.",
      },
    ],
    answer: "There is a new column for it.",
  },
];

/** The same session goes on, until Pi alone has to make room, too. */
export const later: readonly Turn[] = [
  {
    user: "Send a mail when a payment fails.",
    gist: "A mail after a failure.",
    reads: [
      {
        path: "src/mail/send.ts",
        note: "Mails go out through src/mail/send.ts.",
      },
      {
        path: "src/mail/failed.ts",
        note: "A failed payment sends one mail with a link.",
      },
    ],
    answer: "One mail goes out, with a link to the cart.",
  },
  {
    user: "Add gift cards to the cart.",
    gist: "Gift cards in the cart.",
    reads: [
      { path: "src/cart/cart.ts", note: "The cart is in src/cart/cart.ts." },
      {
        path: "src/cart/gift.ts",
        note: "Gift cards are paid out before the rest.",
      },
    ],
    answer: "A gift card is used first, then the rest is paid.",
  },
];

export interface Question {
  user: string;
  search: string;
  answer: string;
  /** The words that no summary has. */
  words: string;
}

/** What somebody asks when the answer has left the context. */
export const question: Question = {
  user: "Which port did we give staging, and why?",
  search: "staging port",
  answer: "Port 48213, because the old shop still has 5432.",
  words: "48213",
};

/** The home page lets a visitor choose between three. */
export const questions: readonly Question[] = [
  question,
  {
    user: "What was my rule for refunds, word for word?",
    search: "refund twice support",
    answer: "“Never refund an order twice. Ask support first.”",
    words: "Never refund an order twice.",
  },
  {
    user: "What did the checkout test expect?",
    search: "checkout test instead",
    answer: "1999. It got 1998.",
    words: "1999",
  },
];

/** The same question a day later, in a new session of the same project. */
export const nextDay = {
  user: "Which port did we give staging yesterday?",
  answer: "Port 48213. The old shop still has 5432.",
};

/** A log that is too long for any summary. */
export const largeFile = {
  user: "Why did the import stop last night?",
  path: "logs/import.log",
  answer: "One tea has no price: Ceylon 7, in row 1203.",
};
