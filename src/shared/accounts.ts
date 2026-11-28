export interface Account {
  id: string;
  name: string;
  email: string;
  role: 'buyer' | 'admin';
}

export const minPasswordLength = 15;
export const maxPasswordLength = 128;
