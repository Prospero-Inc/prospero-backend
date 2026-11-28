import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/jwt-guard';
import { ReconciliationService } from '../services/reconciliation.service';
import { CreateBalanceCheckpointsDto } from '../domain/dto/create-balance-checkpoints.dto';

@ApiTags('reconciliation')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@Controller('reconciliation')
export class ReconciliationController {
  constructor(private readonly reconciliationService: ReconciliationService) {}

  @Get()
  @ApiOperation({
    summary:
      'Cuadre con el banco por bolsa (Necesidad = BAC, Deseo = Agrícola): base, presupuestado y gastado desde la base, saldo esperado, pistas e historial.',
  })
  getView(@Request() req) {
    return this.reconciliationService.getView(req.user.userId);
  }

  @Post('checkpoints')
  @ApiOperation({
    summary:
      'Ajustar y guardar: el saldo disponible real de una o ambas bolsas pasa a ser su nueva base. El esperado y el corte los calcula el servidor. No crea movimientos.',
  })
  createCheckpoints(@Request() req, @Body() dto: CreateBalanceCheckpointsDto) {
    return this.reconciliationService.createCheckpoints(req.user.userId, dto);
  }

  @Delete('checkpoints/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary:
      'Borra un cuadre propio cargado por error; la base de esa bolsa vuelve al anterior. 404 si no existe o es de otro usuario.',
  })
  removeCheckpoint(@Request() req, @Param('id', ParseIntPipe) id: number) {
    return this.reconciliationService.removeCheckpoint(req.user.userId, id);
  }
}
