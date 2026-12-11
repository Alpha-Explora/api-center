import { createGeoCache } from '../../shared/geo-cache';
import { createGeocodingProvider, type GeocodingProvider } from '../../shared/geocoding-provider';

const geoCache = createGeoCache();

export class ReverseGeocodeService {
  constructor(private readonly provider: GeocodingProvider = createGeocodingProvider()) {}

  async execute(input: { latitude: number; longitude: number; language?: string }) {
    const { latitude, longitude, language } = input;
    return geoCache.getOrLoad(
      { type: 'reverse', latitude, longitude, language },
      () => this.provider.reverse({ latitude, longitude, language }),
    );
  }
}
