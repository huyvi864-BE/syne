import { db } from '../../db/client.js';
// Intentional circular dependency with src/domain/orders for syne check demo.
import { listOrdersForUser } from '../orders/service.js';

export async function getUserById(id: string) {
  return { id, rows: await db.query('SELECT * FROM "User"') };
}

export async function getUserWithOrders(id: string) {
  return listOrdersForUser(id);
}
