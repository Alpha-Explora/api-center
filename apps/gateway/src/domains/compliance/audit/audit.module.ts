import { Global, Module } from "@nestjs/common";
import { DatabaseModule } from "@database/database.module";
import { AuditEventsService } from "./audit-events.service";

@Global()
@Module({
  imports: [DatabaseModule],
  providers: [AuditEventsService],
  exports: [AuditEventsService],
})
export class AuditModule {}
