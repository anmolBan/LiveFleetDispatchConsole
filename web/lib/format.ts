import type { OrderView } from '@fleet/shared';

const time = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const timeWithSeconds = new Intl.DateTimeFormat('en-IN', { timeStyle: 'medium', timeZone: 'Asia/Kolkata' });

export const formatTime = (value: string | number) => time.format(new Date(value));
export const formatClock = (value: string | number) => timeWithSeconds.format(new Date(value));

export function statusText(order: OrderView): string {
  if (order.assignmentStatus === 'offered') return 'Waiting for driver';
  return { created: 'New', assigned: 'Driver on the way', picked_up: 'Picked up', delivered: 'Delivered', cancelled: 'Cancelled' }[order.status];
}

/** Whether the driver is expected to arrive after the deadline. */
export const willBeLate = (order: OrderView) =>
  order.status !== 'delivered' && order.eta !== null && Date.parse(order.eta) > Date.parse(order.deadline);

export const isActive = (order: OrderView) => order.status === 'assigned' || order.status === 'picked_up';
