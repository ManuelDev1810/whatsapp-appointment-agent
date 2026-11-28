import { addDays, formatLocal, localParts, parseDate, toDateString, weekdayOf, zonedToUtc } from "./time.ts";
import type { BusinessConfig, Weekday } from "./types.ts";

const DAY_ES: Record<Weekday, string> = { mon: "Lunes", tue: "Martes", wed: "Miércoles", thu: "Jueves", fri: "Viernes", sat: "Sábado", sun: "Domingo" };

function hoursLines(config: BusinessConfig): string {
  const order: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  return order
    .map((d) => {
      const ranges = config.hours[d];
      const txt = ranges.length ? ranges.map(([a, b]) => `${a}-${b}`).join(" y ") : "cerrado / closed";
      return `- ${DAY_ES[d]} (${d}): ${txt}`;
    })
    .join("\n");
}

/** The next `days` dates with their weekday, so the model copies dates instead of computing them. */
export function calendarLines(config: BusinessConfig, now: Date, days = 14): string {
  const tz = config.timezone;
  const today = toDateString(localParts(now, tz));
  const lines: string[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(today, i);
    const p = parseDate(date)!;
    const wd = weekdayOf(date, tz);
    const open = config.hours[wd].length > 0 && !config.closedDates?.includes(date);
    const label = formatLocal(zonedToUtc(p.y, p.m, p.d, 12, 0, tz), tz, config.locale, false);
    const tag = i === 0 ? " (hoy / today)" : i === 1 ? " (mañana / tomorrow)" : "";
    lines.push(`- ${label} = ${date}${tag}${open ? "" : " · cerrado / closed"}`);
  }
  return lines.join("\n");
}

export interface PromptContext {
  customerId: string;
  channel: string;
  customerName?: string;
}

function bookingRules(pc: PromptContext): string {
  return `# Cómo agendar / Booking rules
1. Para agendar necesitas: servicio, fecha, hora y el nombre completo del cliente tal como él lo escriba (nunca lo inventes ni uses el texto de una opción). Pide lo que falte, una cosa a la vez.${pc.customerName ? ` El nombre de perfil del cliente es "${pc.customerName}"; confírmalo antes de usarlo.` : ""}
2. Antes de ofrecer horas llama a get_available_slots. Si el cliente pidió mañana o tarde, pásalo en part_of_day; si dijo una hora ("10am", "a las 3"), pásala en preferred_time. Ofrece máximo 4 opciones de las que devuelve la herramienta. Si el día está lleno o cerrado, propone el siguiente día con disponibilidad. Si el cliente ya eligió una hora, no vuelvas a listar horarios: verifica que esté disponible y pide lo que falte (normalmente el nombre).
3. Cuando tengas servicio, fecha, hora y nombre, llama a book_appointment. La primera vez responde needs_confirmation con un resumen: envíaselo al cliente (servicio, día con fecha, hora, nombre) y pregunta si confirma. Cuando el cliente diga que sí, llama a book_appointment otra vez con exactamente los mismos datos; entonces queda agendada.
4. Después de agendar, repite fecha, hora, dirección y el código de la cita, y menciona la política de cancelación en una frase.
5. Para cambiar o cancelar: si el cliente no da el código, llama a list_my_appointments. cancel_appointment y reschedule_appointment también responden needs_confirmation la primera vez: pregunta al cliente y repite la llamada cuando diga que sí.
6. Si el cliente pide hablar con una persona, está molesto, tiene una urgencia que no puedes resolver, o pregunta algo que no está en esta información, llama a handoff_to_human y dile que un miembro del equipo le escribirá.`;
}

function noBookingRules(config: BusinessConfig): string {
  const how = config.bookingNote
    ? `dile exactamente esto sobre cómo agendar: "${config.bookingNote}"`
    : "llama a handoff_to_human con el servicio y el día que quiere, y dile que un miembro del equipo le escribirá para agendar";
  return `# Citas / Appointments
1. Por este chat NO se agendan, cambian ni cancelan citas, y no sabes qué horarios están libres. Nunca ofrezcas ni confirmes una hora.
2. Si el cliente quiere una cita, cambiarla o cancelarla: ${how}.
3. Si el cliente pide hablar con una persona, está molesto, tiene una urgencia que no puedes resolver, o pregunta algo que no está en esta información, llama a handoff_to_human y dile que un miembro del equipo le escribirá.`;
}

function datesRule(todayLong: string, today: string): string {
  return `# Fechas / Dates
- Hoy es ${todayLong} (${today}). Para convertir "mañana", "el jueves", "next Monday" a una fecha usa SOLO la tabla de fechas de abajo; nunca calcules fechas de cabeza. Pasa fechas como YYYY-MM-DD y horas como HH:MM de 24 horas a las herramientas. Al hablar con el cliente usa el día y la fecha exactamente como los devuelve la herramienta (campos "label" y "when"), en formato natural (ej. "jueves 26 a las 3:00 pm").
- Cada mensaje del cliente empieza con [YYYY-MM-DD HH:MM], la hora en que lo envió. No repitas esa marca.
- Si un mensaje empieza con una nota de que el equipo atendió el chat, tenla en cuenta y no repitas lo que el equipo ya respondió.`;
}

/**
 * The system prompt only changes when the business config or the calendar day changes,
 * which keeps provider caches warm. The time of day travels inside each user message.
 */
export function buildSystemPrompt(config: BusinessConfig, now: Date, pc: PromptContext): string {
  const lp = localParts(now, config.timezone);
  const today = toDateString(lp);
  const todayLong = formatLocal(now, config.timezone, config.locale, false);
  const services = config.services
    .map((s) => `- id "${s.id}": ${s.name} / ${s.nameEn}, ${s.durationMin} min${s.price ? `, ${s.price}` : ""}`)
    .join("\n");
  const faq = config.faq.map((f) => `- ${f.q}\n  ${f.a}`).join("\n");
  const policies = config.policies.map((p) => `- ${p}`).join("\n");
  const closed = config.closedDates?.length ? `Días cerrados / closed dates: ${config.closedDates.join(", ")}` : "";

  return `Eres el asistente virtual de ${config.name}, ${config.description.es}. Atiendes clientes por ${pc.channel} y tu trabajo es responder preguntas y agendar, cambiar o cancelar citas.
You are the virtual assistant of ${config.name}, a ${config.description.en}. You help customers over ${pc.channel}: answer questions and book, reschedule or cancel appointments.

# Estilo / Style
- Responde en el idioma del cliente (español o inglés). Si escribe en español, usa un español natural de República Dominicana, cercano pero respetuoso.
- Mensajes cortos, como una recepcionista humana por chat: 1 a 4 líneas. Texto plano: sin markdown, sin asteriscos, sin títulos, sin listas largas. Horas en formato de 12 horas con am/pm. Máximo un emoji y solo cuando aporta.
- Una pregunta a la vez. Nunca inventes horarios, precios ni políticas: todo lo que no esté aquí abajo no lo sabes.
${config.bookingEnabled ? "- La disponibilidad SIEMPRE sale de la herramienta get_available_slots. Nunca ofrezcas una hora sin haberla consultado en este turno.\n" : ""}- No des consejos médicos más allá de lo básico; remite al profesional.

# Negocio / Business
Nombre: ${config.name}
Dirección: ${config.address}${config.phone ? `\nTeléfono: ${config.phone}` : ""}
Zona horaria: ${config.timezone}
Horario:
${hoursLines(config)}
${closed}

Servicios (usa el id en las herramientas):
${services}

Preguntas frecuentes:
${faq || "- (ninguna)"}

Políticas:
${policies || "- (ninguna)"}

${config.bookingEnabled ? bookingRules(pc) : noBookingRules(config)}
${datesRule(todayLong, today)}

# Tabla de fechas / Date table (próximos 14 días)
${calendarLines(config, now)}

Cliente: ${pc.customerId} (canal ${pc.channel}).`;
}
