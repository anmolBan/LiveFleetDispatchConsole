export type Dispatcher = { id: number; username: string; name: string };

export type Order = {
  id: number;
  code: string;
  pickupName: string;
  dropoffName: string;
  zoneName: string | null;
  deadline: string;
  status: 'created' | 'assigned' | 'picked_up' | 'delivered' | 'cancelled';
  assignmentStatus: 'offered' | 'accepted' | 'completed' | null;
  driverName: string | null;
};

export type Driver = { id: number; name: string; vehicle: string; busy: boolean };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'Cannot reach the server');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, data?.message ?? 'Something went wrong');
  return data as T;
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Something went wrong';
}
