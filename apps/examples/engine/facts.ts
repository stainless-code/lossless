import { formatEvalTable, runEval } from "lossless-core";

const results = [];
for (const turns of [100, 400, 1000]) {
  const session = { seed: 1, turns, needles: 20, fillerChars: 300 };
  results.push(
    await runEval(session, { passes: 100, record: false }),
  );
}
if (results.some(({ failed }) => failed > 0))
  throw new Error("A fact wasn't found again");
console.log(formatEvalTable(results));
