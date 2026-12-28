import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtGuard } from './guards/jwt.guard';

const family = '11111111-1111-4111-8111-111111111111';
const secret = 'fixture.refresh.secret';
const expiry = new Date(Date.now() + 86400000);
const result = { accessToken: 'access', refreshToken: secret, familyId: family, expiresAt: expiry };
const origin = 'https://test.example';
const route = '/api/v1/auth/browser';
const loginBody = { email:'owner@example.test', password:'password123' };
const cookie = `__Secure-hc_browser_refresh=${secret}`;

describe('browser auth cookie contract', () => {
  let app: INestApplication;
  const service = {browserLogin:jest.fn(),browserRefresh:jest.fn(),browserLogout:jest.fn()};
  beforeAll(async () => {
    const module = await Test.createTestingModule({controllers:[AuthController],providers:[{provide:AuthService,useValue:service}]}).overrideGuard(JwtGuard).useValue({canActivate:()=>true}).compile();
    app = module.createNestApplication();app.setGlobalPrefix('api/v1');app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));await app.init();
  });
  afterAll(async ()=>{await app.close()});
  beforeEach(()=>{jest.resetAllMocks();service.browserLogin.mockResolvedValue(result);service.browserRefresh.mockResolvedValue(result);service.browserLogout.mockResolvedValue(undefined)});
  function post(path:string) {return request(app.getHttpServer()).post(route+path).set('Host','test.example').set('Origin',origin).set('User-Agent','Test browser').set('Sec-Fetch-Site','same-origin').set('X-Requested-With','HomeCloudBrowserAuth');}
  it('creates persistent host-only HttpOnly session without returning refresh credential',async()=>{
    const res=await post('/login').send(loginBody).expect(200);
    expect(res.body).toEqual({accessToken:'access',browserSessionId:family});
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(res.headers['cache-control']).toContain('no-store');
    const header=(res.headers['set-cookie'] as unknown as string[])[0];
    expect(header).toContain(`${cookie};`);expect(header).toContain('HttpOnly');expect(header).toContain('Secure');expect(header).toContain('SameSite=Strict');expect(header).toContain('Path=/api/v1/auth/browser');expect(header).toContain('Expires=');expect(header).not.toContain('Domain=');
  });
  it('refreshes only an expected family using cookie, not a JS supplied token',async()=>{
    await post('/refresh').set('Cookie',cookie).send({familyId:family}).expect(200);
    expect(service.browserRefresh).toHaveBeenCalledWith(secret,family,expect.anything());
  });
  it('rejects cross-site login, refresh and logout before touching service',async()=>{
    for (const path of ['/login','/refresh','/logout']) await post(path).set('Origin','https://foreign.example').set('Sec-Fetch-Site','cross-site').set('Cookie',cookie).send(path==='/login'?loginBody:{familyId:family}).expect(403);
    expect(service.browserLogin).not.toHaveBeenCalled();expect(service.browserRefresh).not.toHaveBeenCalled();expect(service.browserLogout).not.toHaveBeenCalled();
  });
  it('accepts a genuine same-origin HTTPS alias forwarded as canonical ingress Host',async()=>{
    await post('/login').set('Origin','https://alias.example').send(loginBody).expect(200);
  });
  it('requires exact Origin Host when Fetch Metadata is missing',async()=>{
    await request(app.getHttpServer()).post(route+'/login').set('Host','test.example').set('Origin','https://foreign.example').set('X-Requested-With','HomeCloudBrowserAuth').send(loginBody).expect(403);
    expect(service.browserLogin).not.toHaveBeenCalled();
  });
  it('rejects duplicate cookies instead of choosing an ambiguous credential',async()=>{
    await post('/refresh').set('Cookie',`${cookie}; ${cookie}`).send({familyId:family}).expect(401);
    expect(service.browserRefresh).not.toHaveBeenCalled();
  });
  it('logout clears the scoped cookie only after revocation',async()=>{
    const res=await post('/logout').set('Cookie',cookie).send({familyId:family}).expect(200);
    expect(service.browserLogout).toHaveBeenCalledWith(secret,family);
    const header=(res.headers['set-cookie'] as unknown as string[])[0];expect(header).toContain('__Secure-hc_browser_refresh=;');expect(header).toContain('Path=/api/v1/auth/browser');expect(header).toContain('HttpOnly');
  });
});
