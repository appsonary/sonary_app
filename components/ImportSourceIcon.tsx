import React, { useEffect, useState } from 'react';
import { Image } from 'react-native';
import { Globe } from 'lucide-react-native';

interface ImportSourceIconProps {
  /** PNG em base64 fornecido pela extensão, já validado por `validateExternalImportSource`. */
  iconBase64?: string;
  size?: number;
  fallbackColor?: string;
}

/** Ícone da fonte de importação declarado pela extensão, com globo genérico como fallback. */
export const ImportSourceIcon: React.FC<ImportSourceIconProps> = ({
  iconBase64,
  size = 20,
  fallbackColor = '#FFFFFF',
}) => {
  const [hasFailed, setHasFailed] = useState(false);

  useEffect(() => {
    setHasFailed(false);
  }, [iconBase64]);

  if (!iconBase64 || hasFailed) {
    return <Globe color={fallbackColor} size={size} />;
  }
  return (
    <Image
      source={{ uri: `data:image/png;base64,${iconBase64}` }}
      style={{ width: size, height: size }}
      resizeMode="contain"
      onError={() => setHasFailed(true)}
      accessible={false}
      testID="import-source-icon"
    />
  );
};
