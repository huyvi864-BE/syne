import { db } from '@/db/client';
import { getUserById } from '@/domain/users/service';

export async function listOrdersForUser(userId: string) {
  const user = await getUserById(userId);
  return { user, items: await db.query('SELECT * FROM "Order"') };
}

export async function createOrder(userId: string) {
  return { id: 'ord_1', userId };
}
