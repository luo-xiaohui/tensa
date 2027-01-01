export function calculateShipping(order) {
  if (!order || typeof order !== 'object') {
    throw new Error('Invalid order');
  }

  if (order.memberTier === 'vip') {
    return 0;
  }

  if (order.amount > 100) {
    return 0;
  }

  return 12;
}
