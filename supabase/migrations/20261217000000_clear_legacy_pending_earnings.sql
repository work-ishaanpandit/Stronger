-- Migration: Clear legacy pending remuneration entries (Sep 30 – Oct 14, 2026)
-- Marks the specific legacy dates as claimed/settled so they do not reappear in Pending Remuneration.

UPDATE public.earnings
SET
  claimed = true,
  amount_received = COALESCE(r_calc, amount_earned, 0)
WHERE date IN (
  '2026-09-30',
  '2026-10-03',
  '2026-10-08',
  '2026-10-09',
  '2026-10-10',
  '2026-10-13',
  '2026-10-14'
);
