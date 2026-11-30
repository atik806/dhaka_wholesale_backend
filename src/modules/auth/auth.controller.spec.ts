import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

describe('OAuth profile identity', () => {
  it('takes the email from the verified session instead of the request body', async () => {
    const syncOAuthProfile = jest.fn().mockResolvedValue({ id: 'customer' });
    const controller = new AuthController({
      syncOAuthProfile,
    } as unknown as AuthService);
    await controller.syncProfile(
      {
        id: 'customer',
        email: 'verified@example.com',
        name: 'Customer',
        role: 'customer',
      },
      { name: 'Customer', email: 'someone-else@example.com' },
    );
    expect(syncOAuthProfile).toHaveBeenCalledWith(
      'customer',
      'Customer',
      'verified@example.com',
    );
  });
});
