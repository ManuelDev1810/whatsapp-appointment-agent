// Terminal chat with the assistant. Same brain, same tools, no WhatsApp needed.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { createApp } from "./app.ts";

const agent = createApp((m) => console.log(`\x1b[2m${m}\x1b[0m`));
const customerId = process.env["CLI_CUSTOMER"] ?? "cli:+18095550000";
const rl = createInterface({ input: stdin, output: stdout });
let choices: string[] = [];

console.log(`\nChat con ${agent.config.name}. Escribe tu mensaje. Comandos: /reset  /citas  /salir\n`);
for (;;) {
  const line = (await rl.question("\x1b[32mtú>\x1b[0m ")).trim();
  if (!line) continue;
  if (line === "/salir" || line === "/exit") break;
  if (line === "/reset") {
    agent.store.resetConversation(customerId);
    agent.store.save();
    console.log("(conversación reiniciada)\n");
    continue;
  }
  if (line === "/citas") {
    for (const a of agent.store.listAppointments({ customerId })) console.log(`  ${a.code}  ${a.serviceId}  ${a.start}`);
    continue;
  }
  // A bare number picks one of the choices shown after the last reply.
  const picked = /^\d+$/.test(line) ? choices[Number(line) - 1] : undefined;
  const r = await agent.handleRich(customerId, "cli", picked ?? line);
  console.log(`\x1b[36m${agent.config.name}>\x1b[0m ${r.text}`);
  const items = r.options ? (r.options.kind === "buttons" ? r.options.buttons : r.options.rows) : [];
  choices = items.map((it) => ("description" in it && it.description ? `${it.title} (${it.description})` : it.title));
  choices.forEach((c, i) => console.log(`   \x1b[33m${i + 1})\x1b[0m ${c}`));
  console.log("");
}
rl.close();
