// A field that takes a day and a time (datetime-local), in the admin's own zone and to the minute.

/** `ms` as such a field holds it. */
export const fieldTime = (ms: number): string => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** The time that a field's value names; NaN while the field is empty. */
export const timeOfField = (value: string): number => new Date(value).getTime();
