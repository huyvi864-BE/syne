import { formatTitle } from '@/lib/format';
import { TaskCard } from '@acme/ui';
import { listTasks } from '@acme/db';

export default async function HomePage() {
  const tasks = await listTasks();
  return tasks.map((t) => TaskCard({ title: formatTitle(t.title) }));
}
