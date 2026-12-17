"use client";

import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import * as z from "zod";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Form, FormField, FormItem, FormLabel, FormControl, FormDescription, FormMessage } from "@/components/ui/form";
import { Loader2, Save, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { ConsolePage } from "@/app/(dashboard)/components/ConsolePage";
import { PageHead } from "@/app/(dashboard)/components/PageHead";
import { AvatarUpload } from "./AvatarUpload";
import { useSession, refreshSession } from "@/lib/auth.client";
import { orpc } from "@/lib/orpc.client";
import { updateProfileSchema } from "../lib/profile.schema";

interface ProfileData {
  id: string;
  name: string;
  email: string;
  image: string | null;
  createdAt: Date;
}

export function ProfilePage() {
  const { refetch: refetchSession } = useSession();
  const [data, setData] = useState<ProfileData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const form = useForm<z.infer<typeof updateProfileSchema>>({
    resolver: zodResolver(updateProfileSchema),
    defaultValues: { name: "" },
  });

  const currentName = form.watch("name");
  const hasChanges = data ? currentName !== data.name : false;

  const handleSessionRefresh = async () => {
    try {
      await refreshSession();
      await refetchSession();
    } catch (error) {
      console.error("Error refreshing session:", error);
    }
  };

  useEffect(() => {
    fetchProfileData();
  }, []);

  const fetchProfileData = async () => {
    try {
      setLoading(true);
      const result = await orpc.profile.getProfile();
      setData(result);
      form.reset({ name: result.name });
    } catch (error) {
      console.error("Error fetching profile data:", error);
      toast.error("Couldn’t load your profile. Refresh the page to try again.");
    } finally {
      setLoading(false);
    }
  };

  const onSubmit = async (values: z.infer<typeof updateProfileSchema>) => {
    setSaving(true);
    try {
      const result = await orpc.profile.updateProfile(values);
      setData((prev) => (prev ? { ...prev, ...result } : null));
      form.reset({ name: result.name });
      toast.success("Profile updated");
      await handleSessionRefresh();
    } catch (error) {
      console.error("Error updating profile:", error);
      toast.error(error instanceof Error ? error.message : "Couldn’t update your profile");
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    if (data) {
      form.reset({ name: data.name });
    }
  };

  const handleAvatarUpload = (url: string) => {
    setData((prev) => (prev ? { ...prev, image: url } : null));
  };

  const handleAvatarRemove = () => {
    setData((prev) => (prev ? { ...prev, image: null } : null));
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center p-12">
        <Loader2 className="h-8 w-8 animate-spin text-ink-2" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex items-center justify-center p-12">
        <div className="text-center">
          <h2 className="mb-2 text-xl font-semibold text-ink">Profile not found</h2>
          <p className="text-sm text-ink-2">Couldn’t load your profile. Refresh the page to try again.</p>
        </div>
      </div>
    );
  }

  return (
    <ConsolePage>
      <PageHead
        title="Account"
        serifAccent="settings"
        sub="Your personal details and profile picture."
        actions={
          <>
            <Button variant="outline" onClick={handleReset} disabled={!hasChanges || saving} type="button">
              <RotateCcw className="mr-2 h-4 w-4" />
              Discard changes
            </Button>
            <Button type="submit" form="profile-form" disabled={!hasChanges || saving}>
              {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
              Save changes
            </Button>
          </>
        }
      />
      <div className="space-y-8">

        {/* Profile Picture Section */}
        <div className="space-y-4">
          <div>
            <h2 className="text-[17px] font-semibold text-ink">Profile picture</h2>
            <p className="mt-1 text-sm text-ink-2">
              Shown next to your name across ControlClaw
            </p>
          </div>
          <AvatarUpload
            currentImage={data.image}
            userName={data.name}
            userEmail={data.email}
            onUploadComplete={handleAvatarUpload}
            onRemove={handleAvatarRemove}
            onSessionRefresh={handleSessionRefresh}
          />
        </div>

        <Separator />

        {/* Personal Information Section */}
        <div className="space-y-4">
          <div>
            <h2 className="text-[17px] font-semibold text-ink">Personal information</h2>
            <p className="mt-1 text-sm text-ink-2">Your name and email address</p>
          </div>
          <Form {...form}>
            <form id="profile-form" onSubmit={form.handleSubmit(onSubmit)} className="grid md:grid-cols-2 gap-6 max-w-2xl">
              <FormField
                control={form.control}
                name="name"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Display name</FormLabel>
                    <FormControl>
                      <Input placeholder="Enter your name" maxLength={100} {...field} />
                    </FormControl>
                    <FormDescription>How your name appears in ControlClaw</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="space-y-2">
                <FormLabel>Email address</FormLabel>
                <Input value={data.email} disabled className="bg-bg-2" />
                <p className="text-[0.8rem] text-ink-2">You can’t change your email address</p>
              </div>
            </form>
          </Form>
        </div>

        <Separator />

        {/* Account Information Section */}
        <div className="space-y-4">
          <div>
            <h2 className="text-[17px] font-semibold text-ink">Account information</h2>
            <p className="mt-1 text-sm text-ink-2">Your account ID and when you joined</p>
          </div>
          <div className="grid md:grid-cols-2 gap-6">
            <div className="space-y-3">
              <div className="flex justify-between items-center">
                <span className="text-sm font-medium text-ink-2">Account ID</span>
                <span className="font-mono text-sm text-ink">{data.id}</span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-sm font-medium text-ink-2">Member since</span>
                <span className="text-sm text-ink">
                  {new Date(data.createdAt).toLocaleDateString("en-US", {
                    year: "numeric",
                    month: "long",
                    day: "numeric",
                  })}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </ConsolePage>
  );
}
