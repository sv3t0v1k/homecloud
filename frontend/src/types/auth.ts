export interface LoginDto {
  email: string
  password: string
}

export type Tokens =
  | { accessToken: string; refreshToken: string; browserSessionId?: never }
  | { accessToken: string; browserSessionId: string; refreshToken?: never }

export interface User {
  id: number
  email: string
  name: string
  isActive: boolean
  isEmailVerified: boolean
  role: 'ADMIN' | 'USER'
  avatar: string | null
  storageQuota: string | number
  storageUsed: string | number
  createdAt: string
  updatedAt: string
}
