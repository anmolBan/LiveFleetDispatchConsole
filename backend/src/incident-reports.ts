import type { Control, Incident } from '@fleet/shared';
import { AiUnavailable, type Ai } from './ai.ts';
import type { Pool } from './db.ts';
import { stillInControl } from './driver-control.ts';
import { AppError } from './errors.ts';
import { incidentFacts, readNote, SPEECH_HINT } from './incident-notes.ts';
import { driverPosition, findIncident } from './incidents.ts';
import type { ShiftQueue } from './shift-queue.ts';

/** What a driver said or typed. The action ID makes a repeated request harmless. */
export type DriverNote = { actionId: string } & ({ text: string } | { audio: Buffer; contentType: string });

/** Understands a driver's note here, so the shift does not wait for the AI, and then hands the incident to the shift. */
export async function reportIncident(
  pool: Pool, queue: ShiftQueue, ai: Ai, driverId: number, control: Control, note: DriverNote,
): Promise<Incident> {
  const { rows: [run] } = await pool.query<{ sim_now: Date }>(`SELECT sim_now FROM runs WHERE id = $1 AND status = 'active'`, [control.runId]);
  if (!run || !(await stillInControl(pool, driverId, control))) {
    throw new AppError(409, 'NOT_IN_CONTROL', 'You are not driving as this driver any more');
  }
  const repeated = await findIncident(pool, note.actionId);
  if (repeated) return repeated;

  // Time and place of the report, not of the moment the AI has finished reading it
  const position = await driverPosition(pool, control.runId, driverId);
  const transcript = 'text' in note ? note.text : await listen(ai, note.audio, note.contentType);
  const read = await readNote(ai, transcript);
  if (!read) throw new AppError(422, 'NOT_UNDERSTOOD', 'No problem was understood. Please say or type what is wrong.');
  return queue.ask<Incident>({
    type: 'report_incident',
    incident: {
      ...incidentFacts(read, position), runId: control.runId, driverId, actionId: note.actionId, transcript,
      source: 'text' in note ? 'text' : 'voice', at: run.sim_now.getTime(),
    },
  });
}

async function listen(ai: Ai, audio: Buffer, contentType: string): Promise<string> {
  let text: string;
  try {
    text = await ai.transcribe(audio, contentType, SPEECH_HINT);
  } catch (error) {
    if (!(error instanceof AiUnavailable)) throw error;
    throw new AppError(503, 'NO_SPEECH_TO_TEXT', 'Voice notes do not work right now. Please type your message.');
  }
  if (!text) throw new AppError(422, 'NOTHING_HEARD', 'Nothing was heard. Please try again or type your message.');
  return text;
}
