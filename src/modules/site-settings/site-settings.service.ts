import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';
import type { ZodType } from 'zod';
import { PromoBannerSchema } from './promo-banner.schema.js';
import { WhatsAppNumbersSchema } from './whatsapp-numbers.schema.js';

/** Validator and error label for every setting an admin can write. */
const SETTING_SCHEMAS: Record<string, { schema: ZodType; label: string }> = {
  promo_banner: { schema: PromoBannerSchema, label: 'promo banner' },
  whatsapp_numbers: { schema: WhatsAppNumbersSchema, label: 'WhatsApp' },
};

/**
 * Keys the public (unauthenticated) GET endpoints may expose. Everything
 * else — payment config, contact info, keys — stays admin-only. The frontend
 * reads `promo_banner` and `whatsapp_numbers` (the support numbers shown in
 * the footer, contact page and chat button — public by design).
 */
const PUBLIC_SETTINGS_KEYS = ['promo_banner', 'whatsapp_numbers'];

/**
 * Keys an admin write is allowed to create/update. The write path uses the
 * service-role client (RLS is bypassed), so without this an admin request
 * could seed arbitrary rows into `site_settings`. Extend this list when a new
 * setting is actually wired up.
 */
const WRITABLE_SETTINGS_KEYS = Object.keys(SETTING_SCHEMAS);

@Injectable()
export class SiteSettingsService {
  private supabase = createSupabaseAdminClient();

  private validateValue(key: string, value: unknown) {
    const { schema, label } = SETTING_SCHEMAS[key];
    const result = schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        message: `Invalid ${label} settings`,
        errors: result.error.issues.map((issue) => ({
          field: issue.path.join('.'),
          message: issue.message,
        })),
      });
    }
    return result.data;
  }

  async getAll() {
    const { data, error } = await this.supabase
      .from('site_settings')
      .select('key, value')
      .in('key', PUBLIC_SETTINGS_KEYS);

    if (error)
      throw new InternalServerErrorException('Failed to fetch site settings');

    const settings: Record<string, unknown> = {};
    data?.forEach((row) => {
      settings[row.key] = row.value;
    });
    return settings;
  }

  async get(key: string) {
    // Non-allowlisted keys 404 exactly like a missing row, so an attacker
    // cannot distinguish "key exists but hidden" from "key doesn't exist".
    if (!PUBLIC_SETTINGS_KEYS.includes(key)) {
      throw new NotFoundException('Site setting not found');
    }

    const { data, error } = await this.supabase
      .from('site_settings')
      .select('value')
      .eq('key', key)
      .maybeSingle();

    if (error)
      throw new InternalServerErrorException('Failed to fetch site setting');
    if (!data) throw new NotFoundException('Site setting not found');
    return data.value;
  }

  async update(key: string, value: Record<string, unknown>, userId?: string) {
    if (!WRITABLE_SETTINGS_KEYS.includes(key)) {
      throw new BadRequestException(`Unknown site setting: ${key}`);
    }

    const updatePayload: Record<string, unknown> = {
      value: this.validateValue(key, value),
      updated_at: new Date().toISOString(),
    };
    if (userId) updatePayload.updated_by = userId;

    const { data, error } = await this.supabase
      .from('site_settings')
      .upsert({ key, ...updatePayload }, { onConflict: 'key' })
      .select()
      .single();

    if (error)
      throw new InternalServerErrorException('Failed to update site setting');
    return data;
  }

  async updateMany(settings: Record<string, unknown>, userId?: string) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new BadRequestException('Request body must be a JSON object');
    }
    const keys = Object.keys(settings);
    if (keys.length === 0) {
      throw new BadRequestException('No settings provided');
    }
    const unknownKeys = keys.filter(
      (key) => !WRITABLE_SETTINGS_KEYS.includes(key),
    );
    if (unknownKeys.length > 0) {
      throw new BadRequestException(
        `Unknown site setting(s): ${unknownKeys.join(', ')}`,
      );
    }

    const updates = Object.entries(settings).map(([key, value]) => ({
      key,
      value: this.validateValue(key, value),
      updated_by: userId,
      updated_at: new Date().toISOString(),
    }));

    const { data, error } = await this.supabase
      .from('site_settings')
      .upsert(updates, { onConflict: 'key' })
      .select();

    if (error)
      throw new InternalServerErrorException('Failed to update site settings');
    return data;
  }
}
