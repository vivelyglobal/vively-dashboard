/* A valid, made-up proposal and a fixed clock for the visit-hours tests. Nothing here is real data. */
export const NOW = Date.parse('2026-12-17T02:00:00Z'); /* Thursday 2026-12-17 11:00 in Korea */
export const good = () => ({
  place: { name: 'Sample Roastery', address: 'Sample street 1', reserve: 'need', directions: 'Exit 3, five minutes on foot.' },
  closed: {
    has: 'yes',
    rules: [{ freq: 'weekly', nth: null, dow: 6 }],
    holidays: { all: false, onlyDay: false, provisional: false, picks: [] },
    dates: []
  },
  hours: { mode: 'all', stepMin: 30, groups: { a: { start: '10:00', last: '12:00', breaks: [] } } },
  capacity: 2, visitMin: 60, companions: 0, notes: 'Bring the camera.'
});
/* a closed-days-free variant */
export const open = () => { const p = good(); p.closed = { has: 'no', rules: [], holidays: { all: false, onlyDay: false, provisional: false, picks: [] }, dates: [] }; return p; };
export const clone = (x) => JSON.parse(JSON.stringify(x));
