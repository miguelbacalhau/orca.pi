export class ManualRecovery extends Error {
  constructor(message: string) {
    super(`manual recovery required: ${message}`);
    this.name = "ManualRecovery";
  }
}
