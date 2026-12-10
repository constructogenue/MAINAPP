import { Skeleton } from '@cog/design-system';

export default function Loading() {
  return (
    <div className="card card-b" role="status">
      <p className="muted">Loading…</p>
      <Skeleton columns={[{ label: 'Details' }, { label: 'Status' }]} />
    </div>
  );
}
