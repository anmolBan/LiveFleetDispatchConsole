'use client';

import type { ZoneTotals } from '@fleet/shared';
import type { LiveState } from '@/lib/live-feed';

type Props = {
  totals: ZoneTotals[];
  drivers: LiveState['drivers'];
  selected: string | null;
  onSelect: (zone: string | null) => void;
  onSelectDriver: (driverId: number) => void;
};

const STATUS = {
  free: { text: 'Free', dot: 'bg-green-700' },
  busy: { text: 'Busy', dot: 'bg-blue-600' },
  no_signal: { text: 'No signal', dot: 'bg-slate-400' },
};

/** Drivers and orders per zone. Choosing a zone narrows the page down to it. */
export function ZoneTable({ totals, drivers, selected, onSelect, onSelectDriver }: Props) {
  const zone = totals.find((candidate) => candidate.name === selected);
  const names = new Map(drivers.map((driver) => [driver.id, driver.name]));
  const count = (item: ZoneTotals, status: keyof typeof STATUS) => item.drivers.filter((driver) => driver.status === status).length;
  const silent = totals.reduce((sum, item) => sum + count(item, 'no_signal'), 0);

  return (
    <section className="border-b border-slate-200 py-2 text-sm">
      <table className="w-full tabular-nums">
        <thead className="text-xs text-slate-600">
          <tr>
            <th rowSpan={2} scope="col" className="px-4 text-left align-bottom text-base font-semibold text-slate-900">Zones</th>
            <th colSpan={2} scope="colgroup" className="font-normal">Drivers</th>
            <th colSpan={2} scope="colgroup" className="pr-2 font-normal">Orders</th>
          </tr>
          <tr>
            {['Free', 'Busy', 'Waiting', 'Active'].map((title) => (
              <th key={title} scope="col" className="px-1 text-right font-medium last:pr-4">{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {totals.map((item) => {
            const free = count(item, 'free');
            const short = item.waiting > free;
            return (
              <tr
                key={item.name}
                onClick={() => onSelect(item.name === selected ? null : item.name)}
                className={`cursor-pointer ${item.name === selected ? 'bg-blue-50' : 'hover:bg-slate-50'}`}
              >
                <th scope="row" className="py-1 pl-4 text-left font-normal">
                  <button aria-pressed={item.name === selected} className={item.name === selected ? 'font-semibold' : ''}>
                    {item.name.replace(' Zone', '')}
                  </button>
                </th>
                <td className="px-1 text-right">{free}</td>
                <td className="px-1 text-right">{count(item, 'busy')}</td>
                <td className={`px-1 text-right ${short ? 'font-semibold text-red-700' : ''}`} title={short ? 'More orders waiting than free drivers' : undefined}>
                  {item.waiting}
                </td>
                <td className="px-1 pr-4 text-right">{item.active}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {silent > 0 && <p className="px-4 pt-1 text-xs text-slate-600">Not counted: {silent} without signal for over a minute.</p>}

      {zone && (
        <div className="px-4 pt-2">
          <div className="flex items-baseline justify-between">
            <h3 className="font-medium">Drivers in {zone.name} ({zone.drivers.length})</h3>
            <button onClick={() => onSelect(null)} className="text-blue-700 hover:underline">Show all zones</button>
          </div>
          <ul className="mt-1 max-h-32 overflow-y-auto">
            {zone.drivers.map(({ id, status }) => (
              <li key={id}>
                <button onClick={() => onSelectDriver(id)} className="flex w-full items-center gap-2 py-0.5 text-left hover:bg-slate-50">
                  <span className={`size-2.5 rounded-full ${STATUS[status].dot}`} />
                  <span className="flex-1">{names.get(id) ?? `Driver ${id}`}</span>
                  <span className="pr-2 text-slate-600">{STATUS[status].text}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
