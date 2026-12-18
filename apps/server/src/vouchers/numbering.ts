import { toDevanagariDigits } from '@pa/core';

/** Automatic description of a tax deposit made together with its payment; rewritten when that payment is renumbered. */
export const depositNarration = (paymentNumber: number) => `कर जम्मा (गो.भौ.नं. ${toDevanagariDigits(String(paymentNumber))} को कर कट्टी)`;
