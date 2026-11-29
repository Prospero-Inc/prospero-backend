import {
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  Request,
  Query,
  Patch,
  Param,
  HttpCode,
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { UserService } from '../user/user.service';
import { CreateUserDTO } from '../user/dto/create-user.dto';
import { UpdateUserDto } from '../user/dto/update-user.dto';
import { LoginDTO } from '../user/dto/login.dto';
import { JwtAuthGuard } from './jwt-guard';
import { LoginEmailThrottleGuard } from './guards/login-email-throttle.guard';
import { DeleteAccountUserThrottleGuard } from './guards/delete-account-user-throttle.guard';
import { Enable2FAType } from './types';
import { ValidateTokenDTO } from './dto/validate-token.dto';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  ActivateUserDto,
  DeleteAccountDto,
  LogoutDto,
  RefreshTokenDto,
  ResendVerificationDto,
  VerifyLoginTwoFactorDto,
} from './dto';
import { RequestResetPasswordDto } from './dto/request-reset-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { validate } from 'class-validator';

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly usersService: UserService,
    private readonly authService: AuthService,
  ) {}

  @Post('signup')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Registrar un nuevo usuario' })
  @ApiResponse({
    status: 201,
    description: 'El usuario ha sido creado con éxito.',
  })
  @ApiResponse({ status: 400, description: 'Datos de entrada inválidos.' })
  async signup(@Body() createAuthDto: CreateUserDTO) {
    return await this.usersService.create(createAuthDto);
  }

  @Post('login')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @UseGuards(LoginEmailThrottleGuard)
  @ApiOperation({ summary: 'Iniciar sesión con un usuario registrado' })
  @ApiResponse({ status: 200, description: 'Inicio de sesión exitoso.' })
  @ApiResponse({ status: 401, description: 'Credenciales incorrectas.' })
  async login(@Body() loginDTO: LoginDTO) {
    return await this.authService.login(loginDTO);
  }

  @Post('login/verify-2fa')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Verificar el código 2FA durante el login y obtener el acceso',
  })
  @ApiResponse({ status: 200, description: 'Login completado con éxito.' })
  @ApiResponse({
    status: 401,
    description: 'Token de pre-autenticación o código incorrecto.',
  })
  async verifyLoginTwoFactor(@Body() dto: VerifyLoginTwoFactorDto) {
    return await this.authService.verifyLoginTwoFactor(
      dto.preAuthToken,
      dto.token,
    );
  }

  @Post('refresh')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'Intercambiar un refresh token vigente por un nuevo par access/refresh token (rotación)',
  })
  @ApiResponse({
    status: 200,
    description: 'Nuevo par de tokens generado con éxito.',
  })
  @ApiResponse({
    status: 401,
    description:
      'Refresh token desconocido, expirado o ya revocado (posible reuso).',
  })
  async refresh(@Body() dto: RefreshTokenDto) {
    return await this.authService.refreshToken(dto.refreshToken);
  }

  @Post('logout')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Cerrar sesión revocando el refresh token en el servidor',
  })
  @ApiResponse({ status: 200, description: 'Sesión cerrada con éxito.' })
  async logout(@Body() dto: LogoutDto) {
    await this.authService.logout(dto.refreshToken);
    return {};
  }

  @Post('logout-all')
  @HttpCode(200)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Cerrar sesión en todos los dispositivos (revoca todos los refresh tokens)',
  })
  @ApiResponse({ status: 200, description: 'Sesiones revocadas.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async logoutAll(@Request() req) {
    return await this.authService.logoutAll(req.user.userId);
  }

  @Get('enable-2fa')
  @ApiBearerAuth()
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Habilitar autenticación de dos factores (2FA)' })
  @ApiResponse({ status: 200, description: '2FA habilitado con éxito.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  @ApiResponse({ status: 409, description: '2FA ya estaba activado.' })
  enable2FA(@Request() req): Promise<Enable2FAType> {
    return this.authService.enable2FA(req.user.userId);
  }

  @Post('validate-2fa')
  @ApiBearerAuth()
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Validar el token de 2FA' })
  @ApiResponse({ status: 200, description: 'Token de 2FA validado con éxito.' })
  @ApiResponse({
    status: 401,
    description: 'Usuario no autorizado o token incorrecto.',
  })
  validate2FA(
    @Request() req,
    @Body() validateTokenDTO: ValidateTokenDTO,
  ): Promise<{ verified: boolean }> {
    return this.authService.validate2FAToken(
      req.user.userId,
      validateTokenDTO.token,
    );
  }

  @Post('disable-2fa')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Deshabilitar autenticación de dos factores (2FA) con un código TOTP',
  })
  @ApiResponse({ status: 200, description: '2FA deshabilitado con éxito.' })
  @ApiResponse({
    status: 401,
    description: 'Usuario no autorizado o código incorrecto.',
  })
  disable2FA(@Request() req, @Body() validateTokenDTO: ValidateTokenDTO) {
    return this.authService.disable2FA(req.user.userId, validateTokenDTO.token);
  }

  @Get('profile')
  @ApiBearerAuth()
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Obtener el perfil del usuario autenticado' })
  @ApiResponse({ status: 200, description: 'Perfil del usuario autenticado.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async getProfile(@Request() req) {
    const user = await this.usersService.findProfileById(req.user.userId);
    return {
      msg: 'Profile of authenticated user',
      user,
    };
  }

  @Post('accept-terms')
  @HttpCode(204)
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Aceptar la versión vigente de los Términos y la Política de privacidad',
  })
  @ApiResponse({ status: 204, description: 'Aceptación registrada.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async acceptTerms(@Request() req): Promise<void> {
    await this.usersService.acceptTerms(req.user.userId);
  }

  // POST, not DELETE: the front's HTTP client drops DELETE bodies.
  @Post('delete-account')
  @HttpCode(204)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiBearerAuth('JWT-auth')
  // Order matters: the per-user limit needs req.user.
  @UseGuards(JwtAuthGuard, DeleteAccountUserThrottleGuard)
  @ApiOperation({
    summary:
      'Eliminar la cuenta y todos sus datos (código 2FA si está activa; si no, contraseña)',
  })
  @ApiResponse({ status: 204, description: 'Cuenta eliminada.' })
  @ApiResponse({
    status: 400,
    description: 'La cuenta no tiene contraseña ni 2FA para verificar.',
  })
  @ApiResponse({
    status: 401,
    description: 'Sin sesión, o código/contraseña incorrectos o ausentes.',
  })
  @ApiResponse({ status: 409, description: 'Sync de Gmail en curso.' })
  @ApiResponse({
    status: 429,
    description: 'Demasiados intentos (5/min por IP, 5/15 min por usuario).',
  })
  @ApiResponse({
    status: 503,
    description: 'Google no confirmó la revocación de Gmail; no se borró nada.',
  })
  async deleteAccount(
    @Request() req,
    @Body() dto: DeleteAccountDto,
  ): Promise<void> {
    await this.authService.deleteAccount(req.user.userId, dto);
  }

  @Patch('profile')
  @ApiBearerAuth('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Actualizar el perfil del usuario autenticado' })
  @ApiResponse({ status: 200, description: 'Perfil actualizado con éxito.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async updateProfile(@Request() req, @Body() dto: UpdateUserDto) {
    return await this.usersService.updateProfile(req.user.userId, dto);
  }

  @Get('/activate-account')
  @ApiOperation({ summary: 'Activar la cuenta de usuario' })
  @ApiResponse({ status: 200, description: 'Cuenta de usuario activada.' })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async activateAccount(@Query() activateUserDto: ActivateUserDto) {
    return await this.authService.activateUser(activateUserDto);
  }

  @Patch('/request-reset-password')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Restablecer la contraseña de un usuario' })
  @ApiResponse({
    status: 200,
    description: 'Contraseña restablecida con éxito.',
  })
  @ApiResponse({ status: 401, description: 'Usuario no autorizado.' })
  async requestResetPassword(
    @Body() requestResetPassword: RequestResetPasswordDto,
  ) {
    return await this.authService.requestResetPassword(requestResetPassword);
  }

  @Post('/resend-verification')
  @HttpCode(200)
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: 'Reenviar el correo de verificación de cuenta' })
  @ApiResponse({
    status: 200,
    description:
      'Respuesta genérica: no revela si el correo existe o ya está activo.',
  })
  async resendVerification(@Body() dto: ResendVerificationDto) {
    return await this.authService.resendVerification(dto);
  }

  @Post('/reset-password/:token')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resetPassword(
    @Param('token') token: string,
    @Body()
    data: { password: string; confirmPassword: string },
  ) {
    // These used to be *returned* as a 201 body (leftover from the old
    // server-rendered hbs form), so the change-password SPA — which only
    // checks `response.ok` — showed "password updated" while nothing changed.
    const password = data?.password;
    if (!password || password !== data?.confirmPassword) {
      throw new BadRequestException(['Passwords do not match']);
    }
    const dto = new ResetPasswordDto();
    dto.password = password;
    dto.resetPasswordToken = token;
    const errors = await validate(dto);
    // A malformed token gets the same generic answer as an unknown/used one.
    if (errors.some((error) => error.property === 'resetPasswordToken')) {
      throw new UnprocessableEntityException('This action can not be done');
    }
    if (errors.length) {
      throw new BadRequestException(
        errors.flatMap((error) => Object.values(error.constraints ?? {})),
      );
    }
    return await this.authService.resetPassword(dto);
  }
}
