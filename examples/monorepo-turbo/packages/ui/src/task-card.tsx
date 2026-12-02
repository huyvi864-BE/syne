import { cardPadding } from '@/tokens';
// Intentional custom layer rule violation: UI layer importing DB layer directly
import { listTasks } from '@acme/db';

export function TaskCard({ title }: { title: string }) {
  return { title, padding: cardPadding, load: listTasks };
}
