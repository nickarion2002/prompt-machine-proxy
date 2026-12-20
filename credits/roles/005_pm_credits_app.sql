GRANT SELECT, INSERT ON public.play_receipts TO pm_credits_app;
GRANT UPDATE(environment,product_id,order_hash,pending_ack,retry_after,voided_at,needs_review) ON public.play_receipts TO pm_credits_app;
GRANT SELECT, UPDATE(last_success,lease_until) ON public.play_sync TO pm_credits_app;
