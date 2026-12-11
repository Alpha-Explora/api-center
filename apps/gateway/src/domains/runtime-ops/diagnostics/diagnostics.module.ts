import { Module } from "@nestjs/common";
import { AuthModule } from "@auth/auth.module";
import { RequestDiagnosticsController } from "./request-diagnostics.controller";

@Module({
  imports: [AuthModule],
  controllers: [RequestDiagnosticsController],
})
export class DiagnosticsModule {}
