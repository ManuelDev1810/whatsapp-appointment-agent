export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

export interface ServiceDef {
  id: string;
  name: string;
  nameEn: string;
  durationMin: number;
  price?: string;
}

export interface BusinessConfig {
  name: string;
  timezone: string;
  locale?: string;
  address: string;
  phone?: string;
  description: { es: string; en: string };
  /** Opening ranges per weekday, local time "HH:MM". Empty array = closed. */
  hours: Record<Weekday, [string, string][]>;
  closedDates?: string[];
  slotStepMin: number;
  minLeadMinutes: number;
  maxDaysAhead: number;
  services: ServiceDef[];
  faq: { q: string; a: string }[];
  policies: string[];
  handoffNote?: string;
}

export interface Interval {
  /** ISO 8601 UTC */
  start: string;
  end: string;
}

export interface Appointment {
  code: string;
  customerId: string;
  customerName: string;
  serviceId: string;
  /** ISO 8601 UTC */
  start: string;
  end: string;
  notes?: string;
  status: "confirmed" | "cancelled";
  channel: string;
  createdAt: string;
  updatedAt: string;
  /** Id of the mirrored event in the external calendar, if any. */
  externalId?: string;
}
