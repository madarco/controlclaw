"use client";

import { useState, useRef, useCallback } from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Loader2, Upload, Trash2, ImageIcon } from "lucide-react";
import { toast } from "sonner";
import { validateImageFile, formatFileSize, MAX_FILE_SIZE, ALLOWED_IMAGE_TYPES } from "@/lib/uploads";
import { cn } from "@/lib/utils";
import { initialsFrom, personLabel } from "@/lib/person-name";

interface AvatarUploadProps {
  currentImage?: string | null;
  userName: string;
  /** Falls back to the email's local part for an account that never set a name. */
  userEmail?: string | null;
  onUploadComplete: (url: string) => void;
  onRemove?: () => void;
  /** Called after successful upload/remove to refresh the session data */
  onSessionRefresh?: () => void;
}

export function AvatarUpload({ currentImage, userName, userEmail, onUploadComplete, onRemove, onSessionRefresh }: AvatarUploadProps) {
  const [isUploading, setIsUploading] = useState(false);
  const [isRemoving, setIsRemoving] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Shared with the header avatar, so an account with no name shows the same two letters in both.
  const userInitials = initialsFrom(userName, userEmail);

  const handleFileSelect = useCallback(async (file: File) => {
    const validation = validateImageFile(file);
    if (!validation.valid) {
      toast.error(validation.error);
      return;
    }

    // Create preview
    const reader = new FileReader();
    reader.onload = (e) => {
      setPreviewUrl(e.target?.result as string);
    };
    reader.readAsDataURL(file);

    // Upload file
    setIsUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);

      const response = await fetch("/api/profile/avatar", {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Couldn’t upload the picture");
      }

      const data = await response.json();
      onUploadComplete(data.url);
      setPreviewUrl(null);
      toast.success("Profile picture updated");
      // Refresh session to update avatar in sidebar and nav
      onSessionRefresh?.();
    } catch (error) {
      console.error("Upload error:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t upload the picture");
      setPreviewUrl(null);
    } finally {
      setIsUploading(false);
    }
  }, [onUploadComplete]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFileSelect(file);
    }
    // Reset input so same file can be selected again
    e.target.value = "";
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFileSelect(file);
    }
  };

  const handleRemove = async () => {
    if (!onRemove) return;

    setIsRemoving(true);
    try {
      const response = await fetch("/api/profile/avatar", {
        method: "DELETE",
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || "Couldn’t remove the picture");
      }

      onRemove();
      toast.success("Profile picture removed");
      // Refresh session to update avatar in sidebar and nav
      onSessionRefresh?.();
    } catch (error) {
      console.error("Remove error:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t remove the picture");
    } finally {
      setIsRemoving(false);
    }
  };

  const displayImage = previewUrl || currentImage;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-6">
        {/* Avatar Preview */}
        <div className="relative">
          <Avatar className="h-24 w-24">
            <AvatarImage src={displayImage || undefined} alt={personLabel(userName, userEmail)} />
            <AvatarFallback className="text-2xl">{userInitials}</AvatarFallback>
          </Avatar>
          {isUploading && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50 rounded-full">
              <Loader2 className="h-8 w-8 animate-spin text-white" />
            </div>
          )}
        </div>

        {/* Upload Area */}
        <div className="flex-1">
          <div
            className={cn(
              "border-2 border-dashed rounded-lg p-6 text-center cursor-pointer transition-colors",
              isDragging
                ? "border-brand bg-brand-soft"
                : "border-gray-200 dark:border-gray-800 hover:border-gray-300 dark:hover:border-gray-700",
              isUploading && "pointer-events-none opacity-50"
            )}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept={ALLOWED_IMAGE_TYPES.join(",")}
              onChange={handleInputChange}
              className="hidden"
              disabled={isUploading}
            />
            <div className="flex flex-col items-center gap-2">
              <div className="p-3 rounded-full bg-gray-100 dark:bg-gray-800">
                <ImageIcon className="h-6 w-6 text-gray-500 dark:text-gray-400" />
              </div>
              <div>
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">
                  {isDragging ? "Drop the image to upload it" : "Choose an image or drop it here"}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                  PNG, JPG, GIF or WebP (max {formatFileSize(MAX_FILE_SIZE)})
                </p>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex gap-2 mt-3">
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
            >
              {isUploading ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Upload className="h-4 w-4 mr-2" />
              )}
              Upload picture
            </Button>
            {currentImage && onRemove && (
              <Button
                variant="outline"
                size="sm"
                onClick={handleRemove}
                disabled={isRemoving || isUploading}
                className="text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/20"
              >
                {isRemoving ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 mr-2" />
                )}
                Remove picture
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
