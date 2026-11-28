import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsNumber, IsOptional, Max, Min } from 'class-validator';

const MAX_BALANCE = 10_000_000;
const AMOUNT = { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false };

/** The global pipe's enableImplicitConversion would turn "12.5" into 12.5:
 * read the raw body value so only a real JSON number passes. */
const rawBodyValue = (key: string) =>
  Transform(({ obj }) => (obj as Record<string, unknown>)[key]);

/** At least one bolsa is required (checked in the service). `ahorro` is not
 * a field: the global `forbidNonWhitelisted` rejects it. */
export class CreateBalanceCheckpointsDto {
  @ApiPropertyOptional({
    description:
      'Saldo disponible real de BAC (bolsa Necesidad), en dólares con hasta 2 decimales.',
    minimum: 0,
    maximum: MAX_BALANCE,
    example: 812.4,
  })
  @rawBodyValue('necesidad')
  @IsOptional()
  @IsNumber(AMOUNT)
  @Min(0)
  @Max(MAX_BALANCE)
  necesidad?: number;

  @ApiPropertyOptional({
    description:
      'Saldo disponible real de Agrícola (bolsa Deseo), en dólares con hasta 2 decimales.',
    minimum: 0,
    maximum: MAX_BALANCE,
    example: 145.1,
  })
  @rawBodyValue('deseo')
  @IsOptional()
  @IsNumber(AMOUNT)
  @Min(0)
  @Max(MAX_BALANCE)
  deseo?: number;
}
