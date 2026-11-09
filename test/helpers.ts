import { validateBusinessConfig } from "../src/config.ts";
import type { LlmProvider, LlmRequest, LlmResponse } from "../src/llm/types.ts";
import type { BusinessConfig } from "../src/types.ts";

/** Monday 2026-11-09 08:00 in Santo Domingo (UTC-4). */
export const MONDAY_8AM = new Date("2026-11-09T12:00:00Z");

export function demoConfig(overrides: Partial<BusinessConfig> = {}): BusinessConfig {
  return validateBusinessConfig({
    name: "Clínica Test",
    timezone: "America/Santo_Domingo",
    address: "Calle 1, Santo Domingo",
    description: { es: "clínica de prueba", en: "test clinic" },
    hours: {
      mon: [["08:00", "12:00"], ["13:00", "17:00"]],
      tue: [["08:00", "12:00"], ["13:00", "17:00"]],
      wed: [["08:00", "12:00"], ["13:00", "17:00"]],
      thu: [["08:00", "12:00"], ["13:00", "17:00"]],
      fri: [["08:00", "12:00"], ["13:00", "17:00"]],
      sat: [["08:00", "12:00"]],
      sun: [],
    },
    closedDates: ["2026-11-11"],
    slotStepMin: 30,
    minLeadMinutes: 60,
    maxDaysAhead: 30,
    services: [
      { id: "consulta", name: "Consulta", nameEn: "Consultation", durationMin: 30, price: "RD$1,500" },
      { id: "limpieza", name: "Limpieza", nameEn: "Cleaning", durationMin: 45, price: "RD$2,500" },
    ],
    faq: [{ q: "¿Parqueo?", a: "Sí, gratis." }],
    policies: ["Cancelar con 24h."],
    ...overrides,
  });
}

/** Replays a fixed list of model responses; records every request it received. */
export class ScriptedProvider implements LlmProvider {
  readonly name = "scripted";
  readonly model = "test";
  readonly requests: LlmRequest[] = [];
  private readonly script: LlmResponse[];
  constructor(script: LlmResponse[]) {
    this.script = [...script];
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(req));
    const next = this.script.shift();
    if (!next) throw new Error("script exhausted");
    return next;
  }
}

export class FailingProvider implements LlmProvider {
  readonly name = "failing";
  readonly model = "test";
  async complete(): Promise<LlmResponse> {
    throw new Error("connection refused");
  }
}

export const text = (t: string): LlmResponse => ({ text: t, toolCalls: [] });
export const call = (id: string, name: string, input: Record<string, unknown>, t = ""): LlmResponse => ({ text: t, toolCalls: [{ id, name, input }] });
