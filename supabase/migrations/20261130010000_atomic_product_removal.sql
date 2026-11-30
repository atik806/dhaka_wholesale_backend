-- Delete in the admin UI removes a listing, not its order or inventory history.
-- One transaction also clears saved carts/wishlists. Failures roll back all work.
CREATE OR REPLACE FUNCTION public.archive_product(p_id uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE product_name text;
BEGIN
  UPDATE products SET archived_at = now(), is_featured = false
  WHERE id = p_id AND archived_at IS NULL
  RETURNING name INTO product_name;
  IF NOT FOUND THEN RETURN NULL; END IF;

  DELETE FROM cart_items WHERE product_id = p_id;
  DELETE FROM wishlists WHERE product_id = p_id;
  RETURN jsonb_build_object(
    'message', format('"%s" was removed from the catalog. Order and stock history are preserved.', product_name),
    'archived', true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.archive_product(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_product(uuid) TO service_role;

CREATE POLICY "Archived products stay hidden" ON public.products
AS RESTRICTIVE FOR SELECT TO anon, authenticated
USING (archived_at IS NULL);

-- Serialize new purchases/cart entries with removal of the same product.
-- Existing order items remain editable for cancellation/refund workflows.
CREATE OR REPLACE FUNCTION public.require_active_product()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  PERFORM 1 FROM products
  WHERE id = NEW.product_id AND archived_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product is unavailable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_items_require_active_product BEFORE INSERT ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.require_active_product();
CREATE TRIGGER cart_items_require_active_product BEFORE INSERT ON public.cart_items
FOR EACH ROW EXECUTE FUNCTION public.require_active_product();
CREATE TRIGGER wishlists_require_active_product BEFORE INSERT ON public.wishlists
FOR EACH ROW EXECUTE FUNCTION public.require_active_product();

-- Rollback: deploy the previous API first, drop the three triggers and the
-- two functions, then restore individual archived_at values if desired.
-- Keep archived_at until all application filters have been rolled back.
