import { formatDateLong } from '../../utils/heatmap.js';

const reps = (amount) => `${amount} ${amount === 1 ? 'push-up' : 'push-ups'}`;
const describe = ({ type, amount, record }) =>
  type === 'add'
    ? reps(record.amount)
    : type === 'edit'
      ? `change a set to ${reps(amount)}`
      : `remove a set of ${reps(amount)}`;

/** Names each change the server has not saved, with its own date, oldest first. */
export default function UnsavedSets({ items, title }) {
  const noun = items.every(({ operation }) => operation.type === 'add') ? 'set' : 'change';
  return (
    <>
      <p>
        <strong>{title(`${items.length} ${noun}${items.length === 1 ? '' : 's'}`)}</strong>
      </p>
      <ul className="unsaved-sets">
        {items.map(({ operation, year, localDate }) => (
          <li key={operation.operationId}>
            {localDate ? formatDateLong(localDate) : year}: {describe(operation)}
          </li>
        ))}
      </ul>
    </>
  );
}
