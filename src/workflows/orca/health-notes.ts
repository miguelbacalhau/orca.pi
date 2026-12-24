import { type TSchema, Type } from "typebox";
import { Check } from "typebox/value";

/**
 * The health notes of a build's agents. They load no extension and so have
 * no tool to signal with: their reply may carry a `health` list instead,
 * which Orca files once the turn has ended. The list is added to the schema
 * an agent is handed and taken off its answer before anything else reads
 * it, so no step's identity and no record knows of it.
 */

const noteSchema = Type.Object(
  {
    what: Type.String({ minLength: 1 }),
    where: Type.Optional(Type.String()),
    guess: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
/**
 * What an agent is handed: anything at all, with the shape in words, since its
 * harness checks the whole answer against it, and a note that came out
 * wrong must not cost the turn. `noteSchema` decides what is filed.
 */
const notesSchema = Type.Unknown({
  description:
    'Only when something about how you are run looked wrong (see Health in your instructions): a list with one object each, {"what": what you saw, "where": where (optional), "guess": your guess at the cause (optional)}, all strings. Leave it out otherwise.',
});
export interface HealthNote {
  what: string;
  where?: string;
  guess?: string;
}

/** At most this many notes of one reply are filed: the rest is noise. */
const NOTES_PER_REPLY = 3;

/** `schema` with the optional `health` list, when it is an object's. */
export function withHealthNotes<T extends TSchema>(schema: T): T {
  const object = schema as unknown as {
    type?: string;
    properties?: Record<string, TSchema>;
    additionalProperties?: boolean;
  };
  if (object.type !== "object" || object.properties === undefined)
    return schema;
  if ("health" in object.properties) return schema;
  const { additionalProperties } = object;
  return Type.Object(
    { ...object.properties, health: Type.Optional(notesSchema) },
    additionalProperties === undefined ? {} : { additionalProperties },
  ) as unknown as T;
}

/** An agent's answer without its `health` list, and the notes that list held. */
export function takeHealthNotes(answer: unknown): {
  answer: unknown;
  notes: HealthNote[];
} {
  if (
    typeof answer !== "object" ||
    answer === null ||
    Array.isArray(answer) ||
    !("health" in answer)
  )
    return { answer, notes: [] };
  const { health, ...rest } = answer as { health: unknown };
  const notes = Array.isArray(health)
    ? health.filter((note): note is HealthNote => Check(noteSchema, note))
    : [];
  return { answer: rest, notes: notes.slice(0, NOTES_PER_REPLY) };
}
