import { IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/** Re-authentication for delete-account: `token` if 2FA is on, else `password`. */
export class DeleteAccountDto {
  @ApiPropertyOptional({
    description: 'Contraseña actual (cuando la 2FA está desactivada)',
  })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;

  @ApiPropertyOptional({
    description: 'Código TOTP de 6 dígitos (cuando la 2FA está activa)',
    example: '158287',
  })
  @IsOptional()
  @IsString()
  @Length(6, 6)
  token?: string;
}
