import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const auth: any = {};
vi.mock('../../src/lib/auth', () => ({ useAuth: () => auth, authHeaders: async () => ({}) }));
import AccountMenu from '../../src/components/AccountMenu';

beforeEach(() => {
  Object.assign(auth, {
    user: null,
    ready: true,
    available: true,
    signInWithGoogle: vi.fn(async () => {}),
    signInWithEmail: vi.fn(async () => {}),
    signUpWithEmail: vi.fn(async () => false),
    signOut: vi.fn(async () => {}),
  });
});

describe('sign-in (item 19)', () => {
  it('a guest sees "Sign in"; the dialog offers Google and email + password, and can switch to sign-up', async () => {
    render(<AccountMenu />);
    fireEvent.click(screen.getByTestId('sign-in-button'));
    fireEvent.click(screen.getByTestId('auth-google'));
    expect(auth.signInWithGoogle).toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('auth-email'), { target: { value: ' a@b.co ' } });
    fireEvent.change(screen.getByTestId('auth-password'), { target: { value: 'longenough' } });
    fireEvent.submit(screen.getByTestId('auth-submit').closest('form')!);
    await waitFor(() => expect(auth.signInWithEmail).toHaveBeenCalledWith('a@b.co', 'longenough'));
  });

  it('a wrong password is said plainly', async () => {
    auth.signInWithEmail = vi.fn(async () => {
      throw new Error('Invalid login credentials');
    });
    render(<AccountMenu />);
    fireEvent.click(screen.getByTestId('sign-in-button'));
    fireEvent.change(screen.getByTestId('auth-email'), { target: { value: 'a@b.co' } });
    fireEvent.change(screen.getByTestId('auth-password'), { target: { value: 'longenough' } });
    fireEvent.submit(screen.getByTestId('auth-submit').closest('form')!);
    expect(await screen.findByTestId('auth-error')).toHaveTextContent('Wrong email or password');
  });

  it('signed in: a menu with My trips, Settings and Sign out', () => {
    auth.user = { id: 'u1', email: 'chloe@example.com' };
    render(<AccountMenu />);
    expect(screen.getByTestId('account-button')).toHaveTextContent('C');
    fireEvent.click(screen.getByTestId('account-button'));
    expect(screen.getByTestId('menu-my-trips').getAttribute('href')).toBe('#/trips');
    expect(screen.getByTestId('menu-settings').getAttribute('href')).toBe('#/settings');
    fireEvent.click(screen.getByTestId('menu-sign-out'));
    expect(auth.signOut).toHaveBeenCalled();
  });

  it('without Supabase settings nothing is shown', () => {
    auth.available = false;
    const { container } = render(<AccountMenu />);
    expect(container.innerHTML).toBe('');
  });
});
