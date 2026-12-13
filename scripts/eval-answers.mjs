import { readFile } from "node:fs/promises";
import { embedTexts, disposeEmbeddingModel } from "../lib/embeddings.ts";
import { chunkDocument } from "../lib/chunks.ts";
import { rankChunks } from "../lib/retrieval.ts";
import { answerProvider, answerTimeoutMs, requestAnswer, validateReply } from "../lib/answer-model.ts";

// One model call per question, sequential, never retried. Bedrock calls are paid and require --yes.
// USD per 1M tokens, eu-north-1 on-demand, AWS Price List API, checked 2026-11-29.
const PRICES = {
  "eu.amazon.nova-2-lite-v1:0": { input: 0.363, output: 2.992 },
  "eu.amazon.nova-lite-v1:0": { input: 0.065, output: 0.26 },
};
const local = answerProvider() === "ollama";
const modelId = local ? process.env.OLLAMA_MODEL : process.env.BEDROCK_MODEL_ID;
const document = JSON.parse(await readFile(new URL("./retrieval-eval.json", import.meta.url), "utf8"));
const { questions } = JSON.parse(await readFile(new URL("./answer-eval.json", import.meta.url), "utf8"));
const price = local ? { input: 0, output: 0 } : PRICES[modelId];

if (local) console.log(`Model: ${modelId ?? "(not set)"} on local Ollama; ${questions.length} free calls.`);
else console.log(`Model: ${modelId ?? "(not set)"} in ${process.env.AWS_REGION ?? "(no region)"}; ${questions.length} paid calls.`);
if (!local && !process.argv.includes("--yes")) {
  console.log("Dry run. Re-run with --yes to call Bedrock (npm run eval:answers -- --yes).");
  process.exit(0);
}

const normalize = (text) => text.toLocaleLowerCase("tr").normalize("NFKC").replace(/\s+/g, " ");
const chunks = chunkDocument({ pages: document.pages, characterCount: 0 });
const rows = [];
try {
  const vectors = [];
  for (let i = 0; i < chunks.length; i += 8) vectors.push(...await embedTexts(chunks.slice(i, i + 8).map((chunk) => chunk.text)));
  for (const question of questions) {
    const [vector] = await embedTexts([question.text], "query");
    const passages = rankChunks(chunks, vectors, vector).map(({ chunk }) => ({ id: chunk.id, page: chunk.page, text: chunk.text }));
    const input = { question: question.text, passages };
    const answerable = question.expect.length > 0;
    // Retrieval hit separates search misses from answer-generation errors.
    const retrieved = !answerable || passages.some((passage) => question.expect.some((fact) => normalize(passage.text).includes(normalize(fact))));
    const started = Date.now();
    const row = { text: question.text, answerable, retrieved, inputTokens: 0, outputTokens: 0, outcome: "" };
    try {
      const reply = await requestAnswer(input, AbortSignal.timeout(answerTimeoutMs()));
      Object.assign(row, { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens });
      const answer = validateReply(reply, input);
      const said = normalize(answer.claims.map((claim) => claim.text).join(" "));
      if (!answerable) row.outcome = answer.status === "not_found" ? "CORRECT" : "INVENTED";
      else if (answer.status === "not_found") row.outcome = "NOT_FOUND";
      else row.outcome = question.expect.some((fact) => said.includes(normalize(fact))) ? "CORRECT" : "WRONG_FACT";
      row.claims = answer.claims.map((claim) => `p.${claim.page}: ${claim.text}`);
    } catch (error) {
      row.outcome = `ERROR ${error instanceof Error ? error.name : "unknown"}`;
    }
    row.ms = Date.now() - started;
    rows.push(row);
    console.log(`${row.outcome.padEnd(12)} ${String(row.ms).padStart(5)} ms ${row.retrieved ? "" : "[search missed] "}${row.text}`);
    for (const claim of row.claims ?? []) console.log(`             ${claim}`);
  }
} finally {
  await disposeEmbeddingModel();
}

const count = (filter) => rows.filter(filter).length;
const answerableRows = rows.filter((row) => row.answerable);
const inputTokens = rows.reduce((sum, row) => sum + row.inputTokens, 0);
const outputTokens = rows.reduce((sum, row) => sum + row.outputTokens, 0);
console.log("\nSummary");
console.log(`  answerable correct      ${count((row) => row.answerable && row.outcome === "CORRECT")}/${answerableRows.length} (search found the fact for ${count((row) => row.answerable && row.retrieved)})`);
console.log(`  unanswerable not_found  ${count((row) => !row.answerable && row.outcome === "CORRECT")}/${rows.length - answerableRows.length}`);
console.log(`  invented answers        ${count((row) => row.outcome === "INVENTED")}`);
console.log(`  rejected or errors      ${count((row) => row.outcome.startsWith("ERROR"))}`);
console.log(`  median latency          ${rows.map((row) => row.ms).sort((a, b) => a - b)[Math.floor(rows.length / 2)]} ms`);
console.log(`  tokens                  ${inputTokens} in / ${outputTokens} out`);
if (price) console.log(`  cost                    $${((inputTokens * price.input + outputTokens * price.output) / 1e6).toFixed(4)}`);
else console.log("  cost                    unknown price for this model; add it to PRICES");
