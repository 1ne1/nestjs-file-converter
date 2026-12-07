export type JwtTokenType = 'access' | 'refresh';

export interface JwtClaims {
  sub: string;
  email: string;
  typ: JwtTokenType;
}
