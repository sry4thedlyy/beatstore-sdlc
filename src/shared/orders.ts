import type { VariantKind } from './catalog.js';

export interface Order {
  id: string;
  productTitle: string;
  kind: VariantKind;
  price: string;
  currency: 'RUB';
  status: 'pending' | 'paid' | 'canceled';
  createdAt: string;
  paidAt: string | null;
}
