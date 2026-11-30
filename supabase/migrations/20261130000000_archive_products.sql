-- Products that were sold or have stock history cannot be deleted:
-- order_items, stock_movements and inventory_variants reference them
-- (RESTRICT), and the admin's Delete button failed for almost every product.
-- Such products are archived instead: hidden from the shop, kept for orders.

ALTER TABLE public.products ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_products_active_category
  ON public.products (category_id) WHERE archived_at IS NULL;

-- Category product counts ignore archived products.
CREATE OR REPLACE FUNCTION update_category_product_count()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE categories SET product_count = (SELECT COUNT(*) FROM products WHERE category_id = OLD.category_id AND archived_at IS NULL)
    WHERE id = OLD.category_id;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' AND (OLD.category_id IS DISTINCT FROM NEW.category_id) THEN
    UPDATE categories SET product_count = (SELECT COUNT(*) FROM products WHERE category_id = OLD.category_id AND archived_at IS NULL)
    WHERE id = OLD.category_id;
    UPDATE categories SET product_count = (SELECT COUNT(*) FROM products WHERE category_id = NEW.category_id AND archived_at IS NULL)
    WHERE id = NEW.category_id;
    RETURN NEW;
  ELSE
    UPDATE categories SET product_count = (SELECT COUNT(*) FROM products WHERE category_id = NEW.category_id AND archived_at IS NULL)
    WHERE id = NEW.category_id;
    RETURN NEW;
  END IF;
END;
$$ LANGUAGE plpgsql;

UPDATE categories c
SET product_count = (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.archived_at IS NULL);
