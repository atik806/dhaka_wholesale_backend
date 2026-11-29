import {
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { SiteSettingsService } from './site-settings.service.js';
import { createSupabaseAdminClient } from '../../config/supabase.config.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: jest.fn(),
}));

describe('Promo banner persistence', () => {
  const valid = {
    badge: ' Sale ',
    title: ' Promotion ',
    subtitle: 'Details',
    button_text: 'Shop',
    button_link: '/shop',
    enabled: true,
  };
  const from = jest.fn();
  const upsert = jest.fn();
  const select = jest.fn();
  const single = jest.fn();
  let service: SiteSettingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(createSupabaseAdminClient).mockReturnValue({ from } as never);
    from.mockReturnValue({ upsert });
    upsert.mockReturnValue({ select });
    select.mockResolvedValue({ data: [], error: null });
    single.mockResolvedValue({ data: { key: 'promo_banner' }, error: null });
    service = new SiteSettingsService();
  });

  it('persists normalized settings and the updating administrator', async () => {
    await service.updateMany({ promo_banner: valid }, 'admin-id');
    expect(upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          key: 'promo_banner',
          updated_by: 'admin-id',
          value: { ...valid, badge: 'Sale', title: 'Promotion' },
        }),
      ],
      { onConflict: 'key' },
    );
  });

  it.each([
    null,
    [],
    'invalid',
    {},
    { ...valid, enabled: 'false' },
    { ...valid, title: '  ' },
    { ...valid, title: 'x'.repeat(161) },
    { ...valid, button_text: '' },
    ...['javascript:alert(1)', '//evil.test', '/\\evil.test', 'not a link'].map(
      (button_link) => ({ ...valid, button_link }),
    ),
  ])('rejects invalid banner data before writing: %j', async (value) => {
    await expect(
      service.updateMany({ promo_banner: value }, 'admin-id'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('validates the single-key endpoint as well', async () => {
    await expect(
      service.update('promo_banner', { ...valid, enabled: 'false' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('allows hiding a banner with empty draft text', async () => {
    await service.updateMany({
      promo_banner: { ...valid, enabled: false, title: '', button_text: '' },
    });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('does not report success when the database rejects the save', async () => {
    select.mockResolvedValue({
      data: null,
      error: { message: 'Database unavailable' },
    });
    await expect(
      service.updateMany({ promo_banner: valid }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('WhatsApp numbers persistence', () => {
  const from = jest.fn();
  const upsert = jest.fn();
  const select = jest.fn();
  let service: SiteSettingsService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(createSupabaseAdminClient).mockReturnValue({ from } as never);
    from.mockReturnValue({ upsert });
    upsert.mockReturnValue({ select });
    select.mockResolvedValue({ data: [], error: null });
    service = new SiteSettingsService();
  });

  it('stores numbers in wa.me form with trimmed labels', async () => {
    await service.updateMany(
      {
        whatsapp_numbers: {
          numbers: [
            { label: ' Sales ', number: '01712-345 678' },
            { label: '', number: '+880 1812 345678' },
            { label: 'UK office', number: '+44 7911 123456' },
          ],
        },
      },
      'admin-id',
    );
    expect(upsert).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          key: 'whatsapp_numbers',
          updated_by: 'admin-id',
          value: {
            numbers: [
              { label: 'Sales', number: '8801712345678' },
              { label: '', number: '8801812345678' },
              { label: 'UK office', number: '447911123456' },
            ],
          },
        }),
      ],
      { onConflict: 'key' },
    );
  });

  it('accepts an empty list so every number can be removed', async () => {
    await service.updateMany({ whatsapp_numbers: { numbers: [] } });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    [],
    {},
    { numbers: 'x' },
    { numbers: [{ label: 'a', number: 'abc' }] },
    { numbers: [{ label: 'a', number: '0171234567' }] },
    { numbers: [{ label: 'a', number: '880171234567' }] },
    { numbers: [{ label: 'a', number: '12345' }] },
    { numbers: [{ label: 'x'.repeat(41), number: '01712345678' }] },
    {
      numbers: [
        { label: 'a', number: '01712345678' },
        { label: 'b', number: '+8801712345678' },
      ],
    },
    {
      numbers: Array.from({ length: 11 }, (_, i) => ({
        label: '',
        number: `0171234${String(i).padStart(4, '0')}`,
      })),
    },
  ])('rejects invalid WhatsApp data before writing: %j', async (value) => {
    await expect(
      service.updateMany({ whatsapp_numbers: value }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });

  it('still rejects keys that are not wired up', async () => {
    await expect(
      service.updateMany({ payment_keys: { secret: 'x' } }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(upsert).not.toHaveBeenCalled();
  });
});
