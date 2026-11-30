import { BadRequestException } from '@nestjs/common';
import { UploadService } from './upload.service.js';

jest.mock('../../config/supabase.config.js', () => ({
  createSupabaseAdminClient: () => ({}),
}));

describe('upload input errors', () => {
  it('returns a client error for unsupported file extensions', async () => {
    const service = new UploadService();
    await expect(
      service.uploadImage({ originalname: 'image.txt' } as Express.Multer.File),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
